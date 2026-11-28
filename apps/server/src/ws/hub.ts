import type { WebSocket } from '@fastify/websocket'
import type { ClientMsg, ServerMsg } from '@wikshi/shared'
import { sql } from '../db.ts'
import { hashToken, pairCode, token } from '../crypto.ts'
import { config } from '../config.ts'
import { log } from '../log.ts'

interface Conn {
  ws: WebSocket
  deviceId: string
  userId: string | null
  /** the browser lens, not glasses */
  web?: boolean
}

const byDevice = new Map<string, Conn>()

export function send(conn: Conn | undefined, msg: ServerMsg) {
  if (conn && conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(msg))
  if (conn?.userId && devLog) devLog(conn.userId, msg)
}
/** Dev/test only: a tap on everything the server shows a user (the test harness reads it back). */
let devLog: ((userId: string, msg: ServerMsg) => void) | null = null
export const setDevLog = (f: typeof devLog) => { devLog = f }
/** Dev/test only: runs a client message through the normal handlers, as if the device sent it. */
export const dispatch = async (conn: Conn, msg: ClientMsg) => { for (const h of handlers) await h(conn, msg) }
export const sendToDevice = (deviceId: string, msg: ServerMsg) => send(byDevice.get(deviceId), msg)
export function sendToUser(userId: string, msg: ServerMsg) {
  for (const c of byDevice.values()) if (c.userId === userId) send(c, msg)
}
/** Every live connection (dev tooling). */
export const allConnections = () => [...byDevice.values()]
/** Live connections of a user (dev tooling, broadcast). */
export const connectionsOf = (userId: string) => [...byDevice.values()].filter(c => c.userId === userId)
export const connectedUsers = () => [...new Set([...byDevice.values()].map(c => c.userId).filter(Boolean))] as string[]

type Handler = (conn: Conn, msg: ClientMsg) => Promise<void> | void
const handlers: Handler[] = []
/** Feature modules (home, cards, voice…) register here. */
export const onClientMessage = (h: Handler) => handlers.push(h)
type ReadyHandler = (conn: Conn) => Promise<void> | void
const readyHandlers: ReadyHandler[] = []
/** Called once a device is known to belong to a user (on hello or after pairing). */
export const onDeviceReady = (h: ReadyHandler) => readyHandlers.push(h)

async function issuePairCode(conn: Conn) {
  await sql`update pair_codes set status = 'expired' where device_id = ${conn.deviceId} and status = 'pending'`
  let code = pairCode()
  for (let i = 0; i < 5; i++) {
    const [row] = await sql`insert into pair_codes (code, device_id, expires_at)
      values (${code}, ${conn.deviceId}, now() + interval '10 minutes')
      on conflict (code) do nothing returning code`
    if (row) break
    code = pairCode()
  }
  send(conn, { t: 'pair.code', code, url: new URL('/pair', config.PUBLIC_BASE_URL).toString() })
}

/** Binds a device to a user and hands the glasses a long-lived device token. */
export async function bindDevice(deviceId: string, userId: string, demo: boolean) {
  const deviceToken = token()
  await sql`update devices set user_id = ${userId}, token_hash = ${hashToken(deviceToken)}, paired_at = now() where id = ${deviceId}`
  const [u] = await sql<{ name: string | null; email: string }[]>`select name, email from users where id = ${userId}`
  const conn = byDevice.get(deviceId)
  if (conn) {
    conn.userId = userId
    send(conn, { t: 'paired', deviceToken, name: u?.name ?? u?.email ?? '', demo })
    for (const h of readyHandlers) await h(conn)
  }
  await sql`insert into audit_log (user_id, actor, action, target) values (${userId}, 'user', 'device.paired', ${deviceId})`
}

/** Who the browser's sign-in cookie belongs to (web lens only). */
export type WebAuth = () => Promise<string | null>

async function onHello(ws: WebSocket, msg: Extract<ClientMsg, { t: 'hello' }>, webUser: WebAuth): Promise<Conn> {
  let deviceId: string | undefined
  let userId: string | null = null
  // The web lens is a device too: a signed-in browser binds itself, no code.
  if (msg.app === 'web') {
    const uid = await webUser()
    if (uid) {
      const [d] = await sql<{ id: string }[]>`
        insert into devices (nonce, user_id, label, paired_at) values (${`web:${msg.deviceNonce}`}, ${uid}, 'web', now())
        on conflict (nonce) do update set user_id = excluded.user_id
        returning id`
      deviceId = d!.id
      userId = uid
    }
  }
  if (msg.deviceToken) {
    const [d] = await sql<{ id: string; userId: string | null }[]>`
      select id, user_id from devices where token_hash = ${hashToken(msg.deviceToken)}`
    if (d) { deviceId = d.id; userId = d.userId }
  }
  if (!deviceId && msg.app === 'web') {
    ws.send(JSON.stringify({ t: 'error', text: 'signin' } satisfies ServerMsg))
    ws.close(4001, 'sign in')
    throw new Error('web lens needs a signed-in browser')
  }
  if (!deviceId) {
    const [d] = await sql<{ id: string; userId: string | null }[]>`
      insert into devices (nonce) values (${msg.deviceNonce})
      on conflict (nonce) do update set nonce = excluded.nonce
      returning id, user_id`
    deviceId = d!.id
    userId = null // a nonce alone never proves pairing
  }
  await sql`update devices set last_seen_at = now() where id = ${deviceId}`
  const prev = byDevice.get(deviceId)
  if (prev && prev.ws !== ws) prev.ws.close(4000, 'replaced')
  const conn: Conn = { ws, deviceId, userId, web: msg.app === 'web' }
  byDevice.set(deviceId, conn)
  const [u] = userId ? await sql<{ isDemo: boolean; name: string | null; email: string }[]>`select is_demo, name, email from users where id = ${userId}` : []
  send(conn, { t: 'hello', deviceId, paired: !!userId, demo: !!u?.isDemo, ...(u ? { name: u.name ?? u.email } : {}) })
  if (userId) for (const h of readyHandlers) await h(conn)
  else {
    await issuePairCode(conn)
    // codes last 10 minutes: keep the lens showing a live one until it's paired
    const refresh = setInterval(() => {
      if (conn.userId || conn.ws.readyState !== conn.ws.OPEN) return clearInterval(refresh)
      void issuePairCode(conn).catch(() => {})
    }, 9 * 60_000)
  }
  return conn
}

async function pairDemo(conn: Conn) {
  const [demo] = await sql<{ id: string }[]>`
    select u.id from users u join accounts a on a.user_id = u.id and a.provider = 'google' and a.status = 'active'
    where u.email = ${config.DEMO_ACCOUNT_EMAIL.toLowerCase()} limit 1`
  if (!demo) return send(conn, { t: 'error', text: 'Demo is not set up yet' })
  await sql`update users set is_demo = true where id = ${demo.id}`
  await bindDevice(conn.deviceId, demo.id, true)
}

export function attach(ws: WebSocket, webUser: WebAuth = async () => null) {
  let conn: Conn | null = null
  const alive = setInterval(() => ws.readyState === ws.OPEN && ws.ping(), 25_000)
  ws.on('message', async (raw: Buffer) => {
    let msg: ClientMsg
    try { msg = JSON.parse(String(raw)) } catch { return }
    try {
      if (msg.t === 'hello') { conn = await onHello(ws, msg, webUser); return }
      if (!conn) return
      if (msg.t === 'ping') return send(conn, { t: 'pong' })
      if (msg.t === 'pair.demo' && !conn.userId) return void (await pairDemo(conn))
      if (msg.t === 'unpair' && conn.userId) {
        // signed out on the glasses: the device forgets its owner, and a fresh code is offered
        await sql`insert into audit_log (user_id, actor, action, target) values (${conn.userId}, 'user', 'device.unpaired', ${conn.deviceId})`
        await sql`update devices set user_id = null, token_hash = null where id = ${conn.deviceId}`
        conn.userId = null
        send(conn, { t: 'unpaired' })
        return void (await issuePairCode(conn))
      }
      if (!conn.userId) return
      for (const h of handlers) await h(conn, msg)
    } catch (err) {
      log.error({ err, t: (msg as { t?: string })?.t }, 'ws handler failed')
      if (conn) send(conn, { t: 'error', text: 'Something went wrong', retry: true })
    }
  })
  ws.on('close', () => {
    clearInterval(alive)
    if (conn && byDevice.get(conn.deviceId)?.ws === ws) byDevice.delete(conn.deviceId)
  })
}

export type { Conn }
