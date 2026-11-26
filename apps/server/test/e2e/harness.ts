// End-to-end harness: a fake pair of glasses on the real WebSocket protocol,
// bound to a real test account. Scenarios drive Wikshi by voice (typed or real
// speech) and gestures, then check the real result in Google and Notion.
// Needs a local server with dev endpoints (NODE_ENV != production).
import { randomUUID } from 'node:crypto'
import { sql } from '../../src/db.ts'
import { token, hashToken } from '../../src/crypto.ts'
import type { ServerMsg, Card } from '@wikshi/shared'

export const BASE = process.env.E2E_BASE ?? 'http://localhost:8790'

export interface Glasses {
  userId: string
  deviceId?: string
  email: string
  msgs: (ServerMsg & { at: number })[]
  card: { card: Card; position: { index: number; total: number } } | null
  screen: string
  /** typed voice (no speech recognition): fast */
  say(text: string): Promise<void>
  /** real speech: TTS → microphone → speech recognition */
  speak(text: string, mode?: 'hold' | 'open'): Promise<void>
  tap(): void
  swipe(dir: 'up' | 'down'): void
  double(): void
  openQueue(): void
  /** opens one Home tab ("kind:replies", "kind:work" …) */
  openTab(id: string): void
  /** waits for a message matching pred (only messages after `since`) */
  waitFor<T extends ServerMsg['t']>(t: T, pred?: (m: Extract<ServerMsg, { t: T }>) => boolean, ms?: number, since?: number): Promise<Extract<ServerMsg, { t: T }>>
  /** the spoken/written answer to the last voice turn */
  answer(since: number, ms?: number): Promise<string>
  close(): void
}

export async function glasses(email: string): Promise<Glasses> {
  const [u] = await sql<{ id: string }[]>`select id from users where email = ${email.toLowerCase()}`
  if (!u) throw new Error(`no Wikshi user ${email}: sign in once first`)
  const deviceToken = token()
  await sql`insert into devices (nonce, user_id, token_hash, label, paired_at) values (${`e2e:${randomUUID()}`}, ${u.id}, ${hashToken(deviceToken)}, 'e2e', now())`
  const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws')
  const g: Glasses = {
    userId: u.id, email, msgs: [], card: null, screen: 'boot',
    async say(text) { send({ t: 'voice.text', text }) },
    async speak(text, mode = 'hold') {
      const r = await fetch(`${BASE}/dev/speak`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, text, mode, deviceId: g.deviceId }) })
      if (!r.ok) throw new Error(`speak failed: ${r.status} ${await r.text()}`)
    },
    tap() { send(g.screen === 'card' && g.card ? { t: 'gesture', g: 'tap', screen: 'card', cardId: g.card.card.id, option: g.card.card.option?.index } : { t: 'gesture', g: 'tap', screen: g.screen, suggestionId: 'queue' }) },
    swipe(dir) { send({ t: 'gesture', g: dir, screen: g.screen, cardId: g.card?.card.id }) },
    double() { send({ t: 'gesture', g: 'double', screen: g.screen, cardId: g.card?.card.id }) },
    openQueue() { send({ t: 'gesture', g: 'tap', screen: 'home', suggestionId: 'queue' }) },
    openTab(id) { send({ t: 'gesture', g: 'tap', screen: 'home', suggestionId: id }) },
    waitFor(t, pred = () => true, ms = 90_000, since = 0) {
      return new Promise((resolve, reject) => {
        const hit = () => g.msgs.find(m => m.at >= since && m.t === t && pred(m as never)) as never
        const found = hit()
        if (found) return resolve(found)
        const timer = setInterval(() => { const f = hit(); if (f) { clearInterval(timer); clearTimeout(to); resolve(f) } }, 100)
        const to = setTimeout(() => { clearInterval(timer); reject(new Error(`timed out waiting for ${t}`)) }, ms)
      })
    },
    async answer(since, ms = 90_000) {
      await g.waitFor('answer.end', () => true, ms, since)
      return g.msgs.filter(m => m.at >= since && m.t === 'answer.delta').map(m => (m as { text: string }).text).join('')
    },
    close() { ws.close() },
  }
  const send = (m: unknown) => ws.send(JSON.stringify(m))
  ws.addEventListener('message', ev => {
    const m = JSON.parse(String(ev.data)) as ServerMsg
    g.msgs.push({ ...m, at: Date.now() })
    if (m.t === 'card.show') { g.card = { card: m.card, position: m.position }; g.screen = 'card' }
    if (m.t === 'home') g.screen = g.screen === 'card' ? g.screen : 'home'
    if (m.t === 'card.clear') { g.card = null; g.screen = 'home' }
    if (m.t === 'undo.start') g.screen = 'undo'
    if (m.t === 'result') g.screen = 'result'
    if (m.t === 'onboard') send({ t: 'avatar.choose', id: 'wikshi' }) // skip the picker
  })
  await new Promise<void>((res, rej) => { ws.addEventListener('open', () => res()); ws.addEventListener('error', () => rej(new Error('websocket failed'))) })
  send({ t: 'hello', deviceNonce: `e2e-${randomUUID()}`, deviceToken, app: 'glasses', version: 'e2e' })
  g.deviceId = (await g.waitFor('hello', () => true, 15_000)).deviceId
  await new Promise(r => setTimeout(r, 4000)) // the agent session warms up
  return g
}

// ---- a tiny runner: named scenarios, PASS/FAIL with the reason, a summary ----------------
type Scenario = { name: string; fn: () => Promise<void> }
const scenarios: Scenario[] = []
export const scenario = (name: string, fn: () => Promise<void>) => scenarios.push({ name, fn })
export function check(cond: unknown, msg: string): asserts cond { if (!cond) throw new Error(msg) }

export async function runAll(filter?: string) {
  const results: { name: string; ok: boolean; ms: number; err?: string }[] = []
  const wanted = (n: string) => !filter || filter.toLowerCase().split('|').some(f => n.toLowerCase().includes(f))
  for (const s of scenarios.filter(x => wanted(x.name))) {
    const t0 = Date.now()
    try { await s.fn(); results.push({ name: s.name, ok: true, ms: Date.now() - t0 }); console.log(`PASS  ${s.name}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`) }
    catch (err) { const e = String((err as Error).message ?? err).slice(0, 400); results.push({ name: s.name, ok: false, ms: Date.now() - t0, err: e }); console.log(`FAIL  ${s.name}  (${((Date.now() - t0) / 1000).toFixed(1)}s)\n      ${e}`) }
  }
  const pass = results.filter(r => r.ok).length
  console.log(`\n${pass}/${results.length} passed in ${(results.reduce((a, r) => a + r.ms, 0) / 60000).toFixed(1)} min`)
  return results
}
