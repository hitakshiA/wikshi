import { createHash, randomBytes } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { config } from '../config.ts'
import { sql } from '../db.ts'
import { open, seal } from '../crypto.ts'
import { log } from '../log.ts'

// Notion through its hosted MCP server (mcp.notion.com), the way Notion
// recommends agents connect: OAuth 2.0 with PKCE and dynamic client
// registration. Each user signs in with Notion and picks what to share;
// Wikshi's agent then uses Notion's own tools on their real workspace.

export const NOTION_MCP = 'https://mcp.notion.com/mcp'
const ISSUER = 'https://mcp.notion.com'

interface Meta { authorization_endpoint: string; token_endpoint: string; registration_endpoint: string }
let meta: Meta | null = null
async function metadata(): Promise<Meta> {
  if (meta) return meta
  const r = await fetch(`${ISSUER}/.well-known/oauth-authorization-server`)
  if (!r.ok) throw new Error(`notion mcp metadata ${r.status}`)
  return (meta = await r.json() as Meta)
}

export const redirectUri = () => new URL('/oauth/notion/callback', config.PUBLIC_BASE_URL).toString()

/**
 * Wikshi's client registration with Notion's server: made once per redirect URI and
 * kept (re-registering would orphan everyone's existing grants).
 */
async function clientCreds(): Promise<{ clientId: string; clientSecret: string }> {
  const key = `notion-mcp-client:${redirectUri()}`
  const [row] = await sql<{ value: { clientId: string; secretSealed: string } }[]>`select value from app_kv where key = ${key}`
  if (row) return { clientId: row.value.clientId, clientSecret: open(row.value.secretSealed) }
  const m = await metadata()
  const res = await fetch(m.registration_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Wikshi', client_uri: config.PUBLIC_BASE_URL, redirect_uris: [redirectUri()],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'client_secret_post',
    }),
  })
  const reg = await res.json() as { client_id?: string; client_secret?: string; error?: string }
  if (!res.ok || !reg.client_id || !reg.client_secret) throw new Error(`notion mcp registration failed: ${reg.error ?? res.status}`)
  await sql`insert into app_kv (key, value) values (${key}, ${sql.json({ clientId: reg.client_id, secretSealed: seal(reg.client_secret) } as never)})
    on conflict (key) do nothing`
  log.info('registered Wikshi with Notion MCP')
  return clientCreds() // read back: whoever won a concurrent race is the one we use
}

const b64url = (b: Buffer) => b.toString('base64url')

/** Starts sign-in: returns the URL to send the user to, plus the PKCE verifier to keep with the state. */
export async function startAuth(state: string) {
  const m = await metadata()
  const { clientId } = await clientCreds()
  const verifier = b64url(randomBytes(32))
  const challenge = b64url(createHash('sha256').update(verifier).digest())
  const url = new URL(m.authorization_endpoint)
  for (const [k, v] of Object.entries({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri(), state,
    code_challenge: challenge, code_challenge_method: 'S256', resource: NOTION_MCP,
  })) url.searchParams.set(k, v)
  return { url: url.toString(), verifier }
}

interface Tokens { access_token: string; refresh_token?: string; expires_in?: number }

async function tokenRequest(body: Record<string, string>): Promise<Tokens> {
  const m = await metadata()
  const { clientId, clientSecret } = await clientCreds()
  const res = await fetch(m.token_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...body, client_id: clientId, client_secret: clientSecret, resource: NOTION_MCP }),
  })
  const t = await res.json() as Tokens & { error?: string }
  if (!res.ok || !t.access_token) {
    const e = new Error(`notion mcp token: ${t.error ?? res.status}`) as Error & { code?: string }
    e.code = t.error
    throw e
  }
  return t
}

async function store(userId: string, t: Tokens, externalId: string) {
  await sql`
    insert into accounts (user_id, provider, external_id, scopes, access_sealed, refresh_sealed, access_expires_at, status)
    values (${userId}, 'notion', ${externalId}, '{default}', ${seal(t.access_token)}, ${t.refresh_token ? seal(t.refresh_token) : null},
            ${new Date(Date.now() + (t.expires_in ?? 3600) * 1000)}, 'active')
    on conflict (provider, external_id) do update set user_id = excluded.user_id, access_sealed = excluded.access_sealed,
      refresh_sealed = coalesce(excluded.refresh_sealed, accounts.refresh_sealed), access_expires_at = excluded.access_expires_at, status = 'active'`
}

/** Finishes sign-in: exchanges the code and stores the user's Notion connection (one per Wikshi user). */
export async function finishAuth(userId: string, code: string, verifier: string) {
  const t = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(), code_verifier: verifier })
  await sql`update accounts set status = 'replaced' where user_id = ${userId} and provider = 'notion'`
  await store(userId, t, `mcp:${userId}`)
  log.info({ userId }, 'notion connected via MCP')
}

const refreshing = new Map<string, Promise<string | null>>()

/**
 * A valid access token for the user's Notion, or null if not connected.
 * Refresh tokens rotate on every use, so refreshes are serialized per user
 * (in process, and across processes with a row lock) and each new one is saved
 * before it is used. invalid_grant means the user must reconnect.
 */
export async function notionToken(userId: string): Promise<string | null> {
  const [a] = await sql<{ id: string; accessSealed: string | null; accessExpiresAt: Date | null }[]>`
    select id, access_sealed, access_expires_at from accounts where user_id = ${userId} and provider = 'notion' and status = 'active'
      and external_id like 'mcp:%' limit 1`
  if (!a?.accessSealed) return null
  if (a.accessExpiresAt && a.accessExpiresAt.getTime() > Date.now() + 120_000) return open(a.accessSealed)
  const inflight = refreshing.get(userId)
  if (inflight) return inflight
  const p = (async () => {
    try {
      return await sql.begin(async tx => {
        const [row] = await tx<{ accessSealed: string; refreshSealed: string | null; accessExpiresAt: Date | null; externalId: string }[]>`
          select access_sealed, refresh_sealed, access_expires_at, external_id from accounts where id = ${a.id} for update`
        if (!row) return null
        // another process may have refreshed while we waited for the lock
        if (row.accessExpiresAt && row.accessExpiresAt.getTime() > Date.now() + 120_000) return open(row.accessSealed)
        if (!row.refreshSealed) return null
        try {
          const t = await tokenRequest({ grant_type: 'refresh_token', refresh_token: open(row.refreshSealed) })
          await tx`update accounts set access_sealed = ${seal(t.access_token)}, refresh_sealed = ${t.refresh_token ? seal(t.refresh_token) : row.refreshSealed},
            access_expires_at = ${new Date(Date.now() + (t.expires_in ?? 3600) * 1000)} where id = ${a.id}`
          return t.access_token
        } catch (err) {
          if ((err as { code?: string }).code === 'invalid_grant') {
            await tx`update accounts set status = 'expired' where id = ${a.id}`
            log.warn({ userId }, 'notion grant expired: the user needs to reconnect')
            return null
          }
          throw err
        }
      })
    } finally {
      refreshing.delete(userId)
    }
  })()
  refreshing.set(userId, p)
  return p
}

/** An MCP client on the user's Notion (for executing approved steps and discovery). */
export async function notionClient(userId: string) {
  const token = await notionToken(userId)
  if (!token) return null
  const client = new Client({ name: 'wikshi', version: '0.2.0' })
  await client.connect(new StreamableHTTPClientTransport(new URL(NOTION_MCP), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
  return client
}

const quotaUntil = new Map<string, number>()
/** Notion's MCP has an hourly query allowance: after it says "used up", background work leaves Notion alone for a while. */
export const notionResting = (userId: string) => (quotaUntil.get(userId) ?? 0) > Date.now()

/** Calls one Notion MCP tool and returns its text output. */
const calls = new Map<string, number[]>()
/** Notion MCP calls this user made in the last hour (to understand the allowance). */
export const notionCallsLastHour = (userId: string) => (calls.get(userId) ?? []).filter(t => t > Date.now() - 3600e3).length
function countCall(userId: string, tool: string) {
  const list = (calls.get(userId) ?? []).filter(t => t > Date.now() - 3600e3)
  list.push(Date.now()); calls.set(userId, list)
  if (list.length % 10 === 0) log.info({ userId, tool, lastHour: list.length }, 'notion calls')
}

export async function callNotion(userId: string, tool: string, args: Record<string, unknown>) {
  countCall(userId, tool)
  const c = await notionClient(userId)
  if (!c) throw new Error('Notion is not connected')
  try {
    const r = await c.callTool({ name: tool, arguments: args }) as { content?: { type: string; text?: string }[]; isError?: boolean }
    const text = (r.content ?? []).map(x => x.text ?? '').join('\n')
    if (r.isError) {
      if (/allowance|rate limit|too many requests/i.test(text)) quotaUntil.set(userId, Date.now() + 30 * 60_000)
      throw new Error(text.slice(0, 300) || `${tool} failed`)
    }
    return text
  } finally {
    await c.close().catch(() => {})
  }
}

/** Revokes the user's Notion grant (best effort) and forgets it. */
export async function disconnectNotion(userId: string) {
  const [a] = await sql<{ id: string; refreshSealed: string | null }[]>`
    select id, refresh_sealed from accounts where user_id = ${userId} and provider = 'notion' and status = 'active' limit 1`
  if (!a) return
  if (a.refreshSealed) {
    const { clientId, clientSecret } = await clientCreds()
    await fetch((await metadata()).token_endpoint, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: open(a.refreshSealed), token_type_hint: 'refresh_token', client_id: clientId, client_secret: clientSecret }),
    }).catch(() => {})
  }
  await sql`delete from accounts where id = ${a.id}`
}

const planCache = new Map<string, { at: number; business: boolean }>()
/**
 * Some Notion MCP tools (resolving discussions, reactions, deleting comments,
 * suggested edits) need a Business plan. One harmless probe tells which kind
 * of workspace this is, so Wikshi only offers what will work. Cached for a day.
 */
export async function notionBusiness(userId: string): Promise<boolean> {
  const hit = planCache.get(userId)
  if (hit && Date.now() - hit.at < 86_400_000) return hit.business
  let business = false
  try { await callNotion(userId, 'notion-set-discussion-resolved', { discussion_id: 'discussion://00000000-0000-0000-0000-000000000000/00000000-0000-0000-0000-000000000000/00000000-0000-0000-0000-000000000000', resolved: false }) ; business = true }
  catch (err) { business = !/Business plan/i.test(String((err as Error).message)) }
  planCache.set(userId, { at: Date.now(), business })
  return business
}
export const countAgentCall = (userId: string, tool: string) => countCall(userId, `agent:${tool}`)
