import Fastify, { type FastifyBaseLogger } from 'fastify'
import cors from '@fastify/cors'
import cookie from '@fastify/cookie'
import formbody from '@fastify/formbody'
import websocket from '@fastify/websocket'
import { config } from './config.ts'
import { log } from './log.ts'
import { migrate, sql } from './db.ts'
import { attach } from './ws/hub.ts'
import { sessionUser } from './companion/routes.ts'
import { companionRoutes } from './companion/routes.ts'
import { evenAgentRoutes } from './evenAgent.ts'
import './cards.ts' // registers card/home handlers on the hub
import './voice/index.ts' // hold-to-talk + typed voice
import { startWorker } from './worker.ts'

async function main() {
  await migrate()
  // Undo windows live in memory: a card approved but not yet run when the
  // process stopped goes back to the queue for the user to decide again.
  await sql`update cards set status = 'shown', decided_at = null where status = 'approved'`
  await sql`update cards set status = 'failed' where status = 'executing'`

  const app = Fastify({ loggerInstance: log as FastifyBaseLogger, trustProxy: true })
  await app.register(cors, {
    // The glasses app runs inside the Even app WebView; allow its origin + ours.
    origin: [config.GLASSES_APP_URL, config.PUBLIC_BASE_URL],
    credentials: true,
  })
  await app.register(cookie, { secret: config.SESSION_SECRET })
  await app.register(formbody)
  await app.register(websocket, { options: { maxPayload: 1 << 20 } })

  app.get('/healthz', async () => {
    await sql`select 1`
    return { ok: true, role: config.ROLE }
  })
  app.get('/ws', { websocket: true }, (socket, req) => {
    // a browser may only use its sign-in from our own pages (no cross-site sockets)
    const origin = req.headers.origin
    const sameSite = !!origin && new URL(origin).host === new URL(config.PUBLIC_BASE_URL).host
    const sid = req.cookies.wk_s
    attach(socket, async () => (sameSite && sid ? (await sessionUser(sid))?.userId ?? null : null))
  })
  companionRoutes(app)
  evenAgentRoutes(app)
  // Gmail push (Pub/Sub push subscription): wake that user's worker now
  app.post('/google/push', async (req, reply) => {
    if (!config.GMAIL_PUSH_TOKEN || (req.query as { token?: string }).token !== config.GMAIL_PUSH_TOKEN) return reply.code(403).send()
    try {
      const data = JSON.parse(Buffer.from((req.body as { message?: { data?: string } })?.message?.data ?? '', 'base64').toString()) as { emailAddress?: string }
      const [u] = data.emailAddress ? await sql<{ id: string }[]>`select id from users where email = ${data.emailAddress.toLowerCase()}` : []
      if (u && config.ROLE !== 'web') { const { nudgeUser } = await import('./worker.ts'); nudgeUser(u.id) }
    } catch { /* malformed: ack anyway so Pub/Sub doesn't retry forever */ }
    return reply.code(204).send()
  })
  if (!config.isProd) {
    // Dev only: "say" something to a user's glasses without a microphone.
    const { connectionsOf } = await import('./ws/hub.ts')
    const { sayAs } = await import('./voice/index.ts')
    const { MODELS } = await import('./agent/wikshi.ts')
    app.post('/dev/voice-model', async req => {
      MODELS.talk = String((req.body as { model?: string }).model ?? MODELS.talk) // new sessions only
      return { model: MODELS.talk }
    })
    app.post('/dev/world/reset', async () => {
      const { resetBeats } = await import('./world/sim.ts')
      const [u] = await sql<{ id: string }[]>`select id from users where email = ${config.DEMO_ACCOUNT_EMAIL.toLowerCase()}`
      if (u) await resetBeats(u.id)
      return { ok: !!u }
    })
    // ---- test harness: what the wearer saw and heard, and real voice through STT ----
    const { setDevLog, dispatch } = await import('./ws/hub.ts')
    const events = new Map<string, { at: number; t: string; text?: string; [k: string]: unknown }[]>()
    setDevLog((userId, m) => {
      if (m.t === 'speak.chunk' || m.t === 'pong') return
      const list = events.get(userId) ?? events.set(userId, []).get(userId)!
      const brief: { at: number; t: string; [k: string]: unknown } = { at: Date.now(), t: m.t }
      if (m.t === 'card.show') Object.assign(brief, { title: m.card.title, quote: m.card.quote, draft: m.card.draft, readback: m.card.readback, primary: m.card.primary.label, option: m.card.option, position: m.position })
      else if (m.t === 'home') Object.assign(brief, { greeting: m.view.greeting, hero: m.view.hero, suggestions: m.view.suggestions.map(x => x.label), waiting: m.view.waiting })
      else Object.assign(brief, Object.fromEntries(Object.entries(m).filter(([k]) => k !== 't')))
      list.push(brief)
      if (list.length > 400) list.splice(0, list.length - 400)
    })
    const userByEmail = async (email?: string) => (await sql<{ id: string }[]>`select id from users where email = ${(email ?? config.DEMO_ACCOUNT_EMAIL).toLowerCase()}`)[0]?.id
    app.get('/dev/events', async req => {
      const { email, since } = req.query as { email?: string; since?: string }
      const id = await userByEmail(email)
      const list = (id && events.get(id)) || []
      // answer deltas collapse into the full text
      const out: typeof list = []
      for (const e of list.filter(e => e.at > Number(since ?? 0))) {
        const last = out.at(-1)
        if (e.t === 'answer.delta' && last?.t === 'answer.delta') last.text = String(last.text ?? '') + String(e.text ?? '')
        else if (e.t === 'listen.partial' && last?.t === 'listen.partial') Object.assign(last, e)
        else out.push({ ...e })
      }
      return { now: Date.now(), events: out }
    })
    // speaks `text` with a TTS voice and streams it in as microphone audio (hold-to-talk), so STT,
    // turn-taking, the agent and the spoken reply all run for real
    app.post('/dev/speak', async (req, reply) => {
      const { email, text, mode, deviceId } = req.body as { email?: string; text?: string; mode?: 'hold' | 'open'; deviceId?: string }
      const id = await userByEmail(email)
      // the test's own device when it says which one (a simulator on the same account must not get its speech)
      const conns = id ? connectionsOf(id) : []
      const conn = (deviceId && conns.find(c => c.deviceId === deviceId)) || conns.at(-1)
      if (!conn || !text) return reply.code(404).send({ ok: false, error: 'no connected device' })
      const r = await fetch('https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=linear16&sample_rate=16000&container=none', {
        method: 'POST', headers: { Authorization: `Token ${config.DEEPGRAM_API_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ text }),
      })
      if (!r.ok) return reply.code(502).send({ ok: false, error: `tts ${r.status}` })
      const pcm = Buffer.from(await r.arrayBuffer())
      const t0 = Date.now()
      await dispatch(conn, { t: 'audio.start', mode: mode ?? 'hold' })
      // a real mic keeps streaming after you stop: hands-free mode needs ~2.5 s of silence to hear the end of your turn
      const silence = Buffer.alloc(3200 * ((mode ?? 'hold') === 'open' ? 32 : 4))
      const all = Buffer.concat([pcm, silence])
      for (let i = 0; i < all.length; i += 3200) { // 100 ms frames, in real time
        await dispatch(conn, { t: 'audio.chunk', pcm: all.subarray(i, i + 3200).toString('base64') })
        await new Promise(res => setTimeout(res, 100))
      }
      if ((mode ?? 'hold') === 'hold') await dispatch(conn, { t: 'audio.end' })
      return { ok: true, spokenMs: Math.round((pcm.length / 32000) * 1000), sentAt: t0, releasedAt: Date.now() }
    })
    // signs a test browser in as a local account and goes to `next` (visual QA, screenshots)
    app.get('/dev/login', async (req, reply) => {
      const { email, next } = req.query as { email?: string; next?: string }
      const id = await userByEmail(email)
      if (!id) return reply.code(404).send('no such user')
      const { token } = await import('./crypto.ts')
      const sid = token()
      await sql`insert into sessions (id, user_id, expires_at) values (${sid}, ${id}, now() + interval '2 hours')`
      reply.setCookie('wk_s', sid, { path: '/', httpOnly: true, sameSite: 'lax' })
      return reply.redirect(next && next.startsWith('/') ? next : '/app')
    })
    // re-binds the connected glasses (simulator) to another test account, as if it was paired there
    app.post('/dev/bind', async (req, reply) => {
      const { email, deviceId } = req.body as { email?: string; deviceId?: string }
      const id = await userByEmail(email)
      const { allConnections, bindDevice } = await import('./ws/hub.ts')
      const glasses = allConnections().filter(c => !c.web && (!deviceId || c.deviceId === deviceId))
      const conn = glasses.at(-1)
      if (!id || !conn) return reply.code(404).send({ ok: false, error: !id ? 'no such user' : 'no glasses connected', devices: allConnections().map(c => c.deviceId) })
      const [u] = await sql<{ isDemo: boolean }[]>`select is_demo from users where id = ${id}`
      await bindDevice(conn.deviceId, id, !!u?.isDemo)
      return { ok: true, deviceId: conn.deviceId }
    })
    app.post('/dev/say', async (req, reply) => {
      const { email, text } = req.body as { email?: string; text?: string }
      const [u] = await sql<{ id: string }[]>`select id from users where email = ${(email ?? config.DEMO_ACCOUNT_EMAIL).toLowerCase()}`
      const conns = u ? connectionsOf(u.id) : []
      if (!conns.length || !text) return reply.code(404).send({ ok: false, error: 'no connected device' })
      void sayAs(conns.at(-1)!, text)
      return { ok: true, devices: conns.length }
    })
  }

  await app.listen({ port: config.PORT, host: config.HOST })
  log.info({ url: config.PUBLIC_BASE_URL }, 'wikshi server up')
  if (config.ROLE !== 'web') void startWorker()

  const stop = async () => {
    await app.close()
    await sql.end({ timeout: 5 })
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

main().catch(err => {
  log.fatal({ err }, 'startup failed')
  process.exit(1)
})
