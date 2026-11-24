import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { sql } from '../db.ts'
import { config } from '../config.ts'
import { seal, token } from '../crypto.ts'
import { esc, page, companion } from './html.ts'
import { icon, GOOGLE_G } from './icons.ts'
import { sessionUser } from './routes.ts'
import { notionConnected } from '../notion/notion.ts'
import { PLANS, planOpen, isLocal, type PlanId } from '../plans/plans.ts'
import { brainFor, brainKindOf, type BrainKind } from '../agent/brain.ts'
import { chatgptAuthUrl, finishChatgpt } from '../agent/openai.ts'
import { log } from '../log.ts'

// First-run setup, one step at a time: Google (done at sign-in) → Notion →
// plan → (local Wikshi only) which AI account runs it → glasses or web.

const SESSION_COOKIE = 'wk_s'
type Step = 'notion' | 'plan' | 'brain' | 'device'
const STEPS: { id: Step | 'google'; label: string }[] = [
  { id: 'google', label: 'Google' }, { id: 'notion', label: 'Notion' }, { id: 'plan', label: 'Plan' },
  ...(isLocal() ? [{ id: 'brain' as const, label: 'AI' }] : []), { id: 'device', label: 'Glasses' },
]

interface S { notionSkipped?: boolean; plan?: PlanId; brain?: BrainKind; setupDone?: boolean }
async function state(userId: string): Promise<S> {
  const [u] = await sql<{ settings: S }[]>`select settings from users where id = ${userId}`
  return u?.settings ?? {}
}
async function nextStep(userId: string): Promise<Step | null> {
  const s = await state(userId)
  if (!s.notionSkipped && !(await notionConnected(userId))) return 'notion'
  if (!s.plan) return 'plan'
  if (isLocal() && !s.brain) return 'brain'
  if (!s.setupDone) return 'device'
  return null
}
const merge = (userId: string, v: Partial<S>) => sql`update users set settings = settings || ${sql.json(v as never)} where id = ${userId}`

const CSS = `
.steps { display: flex; gap: 6px; justify-content: center; flex-wrap: wrap; margin: 0 0 var(--space-xl) }
.steps li { list-style: none; font: 600 var(--t-xs)/1 var(--f-ui); padding: 7px 12px; border-radius: 99px; background: var(--sunk); color: var(--ink-3) }
.steps li a { color: inherit; text-decoration: none } .steps li.done:hover { outline: 1px solid var(--accent) }
.steps li.done { background: var(--accent-soft); color: var(--accent-text) } .steps li.on { background: var(--accent); color: var(--accent-ink) }
.setup { display: flex; flex-direction: column; align-items: center; text-align: center; gap: var(--space-md); max-width: 640px; margin: 0 auto }
.setup .lede { max-width: 46ch }
.plans { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-md); width: 100%; text-align: left; margin-top: var(--space-md) }
.plan { display: flex; flex-direction: column; gap: var(--space-sm); padding: var(--space-lg); border: 1px solid var(--line); border-radius: 18px; background: var(--raised, var(--bg)); position: relative }
.plan.pick { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent) }
.plan h3 { font: 400 var(--t-xl)/1 var(--f-display); margin: 0 } .plan .price { font: 600 var(--t-md)/1 var(--f-ui) } .plan .brain { color: var(--ink-2); font-size: var(--t-sm) }
.plan ul { margin: 0; padding-left: 1.1em; display: flex; flex-direction: column; gap: 6px; font-size: var(--t-sm); color: var(--ink-2); flex: 1 }
.plan .lock { position: absolute; top: 14px; right: 14px }
.plan form, .plan .btn { width: 100% } .plan .btn { justify-content: center }
.plan.locked ul { opacity: .8 }
.brains { display: flex; flex-direction: column; gap: var(--space-sm); width: 100%; text-align: left }
.brains form { margin: 0 }
.brains button.row { width: 100%; text-align: left; background: none; border: 1px solid var(--line); border-radius: 14px; padding: var(--space-md); font: inherit; color: inherit; cursor: pointer; display: flex; justify-content: space-between; align-items: center; gap: var(--space-md) }
.brains button.row:hover { border-color: var(--accent) } .brains small { display: block; color: var(--ink-2) }
.pairform { display: flex; gap: var(--space-sm); justify-content: center; flex-wrap: wrap }
.pairform input { font: 600 var(--t-lg)/1 var(--f-ui); letter-spacing: .2em; width: 9ch; text-align: center; padding: 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--bg); color: var(--ink) }
@media (max-width: 760px) { .plans { grid-template-columns: 1fr } }
`

function shell(reply: FastifyReply, step: Step, body: string) {
  const at = STEPS.findIndex(s => s.id === step)
  // finished steps stay one tap away, so a choice can be changed
  const steps = `<ol class="steps">${STEPS.map((s, i) => `<li class="${i < at ? 'done' : i === at ? 'on' : ''}">${i < at && s.id !== 'google' ? `<a href="/setup?step=${s.id}">✓ ${s.label}</a>` : `${i < at ? '✓ ' : ''}${s.label}`}</li>`).join('')}</ol>`
  return reply.type('text/html').send(page('Set up Wikshi', `${steps}<div class="setup">${body}</div>`, { wide: true, css: CSS }))
}

async function me(req: FastifyRequest, reply: FastifyReply) {
  const u = await sessionUser(req.cookies[SESSION_COOKIE])
  if (!u) { void reply.redirect('/signin'); return null }
  return u
}

function planCard(id: PlanId, current: PlanId | undefined) {
  const p = PLANS[id]
  const open = planOpen(id)
  return `<div class="plan${current === id ? ' pick' : ''}${open ? '' : ' locked'}">
    ${open ? '' : '<span class="tag lock">🔒 soon</span>'}
    <h3>${p.name}</h3><div class="price">${p.price}</div><div class="brain">${esc(p.brain)} · ${esc(p.blurb)}</div>
    <ul>${p.features.map(f => `<li>${esc(f)}</li>`).join('')}</ul>
    ${open
      ? `<form method="post" action="/setup/plan"><input type="hidden" name="plan" value="${id}"><button class="btn${id === 'basic' ? '' : ' ghost'}" type="submit">${current === id ? 'Keep' : 'Choose'} ${p.name}</button></form>`
      : `<button class="btn quiet" type="button" disabled>Coming soon</button>`}
  </div>`
}

export function setupRoutes(app: FastifyInstance) {
  app.get('/setup', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const raw = (req.query as { step?: string }).step
    const asked = (raw === 'ai' ? 'brain' : raw) as Step | undefined
    const step = asked && (['notion', 'plan', 'device'].includes(asked) || (asked === 'brain' && isLocal())) ? asked : await nextStep(u.userId)
    if (!step) return reply.redirect('/app')
    const s = await state(u.userId)

    if (step === 'notion') {
      const on = await notionConnected(u.userId)
      return shell(reply, step, `${companion({ size: 96, state: on ? 'done' : 'needs' })}
        <h1>${icon('notion', 28)} ${on ? 'Notion is connected' : 'Connect Notion'}</h1>
        <p class="lede">Wikshi reads your meeting notes and project pages when it prepares a brief, and files action items into your own task list. It never deletes or moves your pages.</p>
        <div class="actions">${on ? '<a class="btn" href="/app/notion?new=1">Choose your task list</a>' : '<a class="btn" href="/connect/notion">Connect Notion</a>'}
        <form method="post" action="/setup/skip-notion" class="inline"><button class="btn quiet" type="submit">${on ? 'Continue' : 'Skip for now'}</button></form></div>
        <small>${GOOGLE_G} Google Workspace is connected.</small>`)
    }
    if (step === 'plan') {
      return shell(reply, step, `<h1>Pick your plan</h1>
        <p class="lede">${isLocal() ? 'You run this Wikshi yourself, so every plan is open: your own AI account pays.' : 'Basic is free and has everything Wikshi does today. Pro and Ultra open when billing launches.'}</p>
        <div class="plans">${(['basic', 'pro', 'ultra'] as const).map(id => planCard(id, s.plan)).join('')}</div>`)
    }
    if (step === 'brain') {
      const kind = s.brain ?? await brainKindOf(u.userId)
      const opt = (k: BrainKind, title: string, sub: string) =>
        `<form method="post" action="/setup/brain"><input type="hidden" name="brain" value="${k}"><button class="row" type="submit"><span><b>${title}</b><small>${sub}</small></span><span>${kind === k && s.brain ? '✓' : '→'}</span></button></form>`
      const err = (req.query as { e?: string }).e
      return shell(reply, step, `<h1>Which AI runs your Wikshi?</h1>
        <p class="lede">This Wikshi runs on your computer, so it can use your own AI account. Your plan picks the model: ${esc(PLANS[s.plan ?? 'basic'].brain)} (or the matching ChatGPT model).</p>
        ${err ? `<p class="err">${esc(err)}</p>` : ''}
        <div class="brains">
          ${opt('claude', 'Claude on this computer', 'Uses the Claude Code sign-in here (run <code>claude</code> and /login first). Your Claude plan’s usage.')}
          ${optLink('openrouter', 'Sign in with OpenRouter', 'Any credits on your OpenRouter account; Claude models through OpenRouter.', '/connect/openrouter', kind === 'openrouter' && !!s.brain)}
          ${optLink('chatgpt', 'Sign in with ChatGPT', 'Your ChatGPT plan’s usage (open-source apps running locally).', '/connect/chatgpt', kind === 'chatgpt' && !!s.brain)}
          ${config.ANTHROPIC_API_KEY ? opt('wikshi', 'The Anthropic API key in .env', 'Billed to that key.') : ''}
        </div>`)
    }
    // device
    return shell(reply, 'device', `${companion({ size: 104, state: 'happy' })}
      <h1>Put Wikshi on your glasses</h1>
      <p class="lede">Open Wikshi on your G2 from the Even app. Your lens shows a six-digit code: type it here.</p>
      <form method="post" action="/pair" class="pairform"><input name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" placeholder="000000" aria-label="Pairing code"><button class="btn" type="submit">Pair</button></form>
      <form method="post" action="/setup/done" class="inline"><button class="btn quiet" type="submit">Pair later</button></form>`)
  })

  app.post('/setup/skip-notion', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    await merge(u.userId, { notionSkipped: true })
    return reply.redirect('/setup')
  })
  app.post('/setup/plan', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const id = String((req.body as { plan?: string }).plan) as PlanId
    if (!PLANS[id] || !planOpen(id)) return reply.redirect('/setup?step=plan')
    await merge(u.userId, { plan: id })
    return reply.redirect('/setup')
  })
  app.post('/setup/done', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    await merge(u.userId, { setupDone: true })
    return reply.redirect('/app')
  })

  // ---- local Wikshi: the user's own AI account ------------------------------------------
  app.post('/setup/brain', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    const brain = String((req.body as { brain?: string }).brain) as BrainKind
    if (!isLocal() || !['claude', 'wikshi'].includes(brain)) return reply.redirect('/setup?step=brain')
    await merge(u.userId, { brain })
    if (brain === 'claude') {
      const ok = await checkBrain(u.userId).catch(err => String(err.message ?? err))
      if (ok !== true) { await sql`update users set settings = settings - 'brain' where id = ${u.userId}`; return reply.redirect(`/setup?step=brain&e=${encodeURIComponent(`Claude on this computer didn't answer: ${ok}. Run claude and /login, then try again.`)}`) }
    }
    return reply.redirect('/setup')
  })

  app.get('/connect/openrouter', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    if (!isLocal()) return reply.redirect('/setup')
    const st = token(24), verifier = randomBytes(32).toString('base64url')
    await sql`insert into oauth_states (state, provider, user_id, code_verifier, expires_at) values (${st}, 'openrouter', ${u.userId}, ${verifier}, now() + interval '10 minutes')`
    const cb = new URL('/oauth/openrouter/callback', config.PUBLIC_BASE_URL); cb.searchParams.set('state', st)
    const url = new URL('https://openrouter.ai/auth')
    url.searchParams.set('callback_url', cb.toString())
    url.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'))
    url.searchParams.set('code_challenge_method', 'S256')
    url.searchParams.set('key_label', 'Wikshi (local)')
    return reply.redirect(url.toString())
  })
  app.get('/oauth/openrouter/callback', async (req, reply) => {
    const q = req.query as { code?: string; state?: string }
    const [st] = q.state ? await sql<{ userId: string; codeVerifier: string }[]>`delete from oauth_states where state = ${q.state} and provider = 'openrouter' and expires_at > now() returning user_id, code_verifier` : []
    if (!q.code || !st) return reply.redirect('/setup?step=brain&e=OpenRouter+sign-in+expired')
    const res = await fetch('https://openrouter.ai/api/v1/auth/keys', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: q.code, code_verifier: st.codeVerifier, code_challenge_method: 'S256' }) })
    const j = await res.json().catch(() => ({})) as { key?: string; error?: { message?: string } }
    if (!j.key) return reply.redirect(`/setup?step=brain&e=${encodeURIComponent(`OpenRouter: ${j.error?.message ?? res.status}`)}`)
    await sql`delete from accounts where user_id = ${st.userId} and provider = 'openrouter'`
    await sql`insert into accounts (user_id, provider, external_id, access_sealed) values (${st.userId}, 'openrouter', ${`openrouter:${st.userId}`}, ${seal(j.key)})`
    await merge(st.userId, { brain: 'openrouter' })
    log.info({ userId: st.userId }, 'openrouter connected')
    const ok = await checkBrain(st.userId).catch(err => String(err.message ?? err))
    if (ok !== true) {
      await sql`update users set settings = settings - 'brain' where id = ${st.userId}`
      return reply.redirect(`/setup?step=brain&e=${encodeURIComponent(`OpenRouter is connected, but it couldn't run: ${ok.replace(/^API Error: /, '')}`)}`)
    }
    return reply.redirect('/setup')
  })

  app.get('/connect/chatgpt', async (req, reply) => {
    const u = await me(req, reply); if (!u) return
    if (!isLocal()) return reply.redirect('/setup')
    const st = token(24)
    const { url, verifier } = await chatgptAuthUrl(st)
    await sql`insert into oauth_states (state, provider, user_id, code_verifier, expires_at) values (${st}, 'chatgpt', ${u.userId}, ${verifier}, now() + interval '10 minutes')`
    return reply.redirect(url)
  })
  // ChatGPT requires a 127.0.0.1 loopback redirect, so this arrives without the localhost cookie: the state carries the user
  app.get('/auth/callback', async (req, reply) => {
    const q = req.query as { code?: string; state?: string; error?: string; error_description?: string; client_id?: string }
    const back = (e?: string) => reply.redirect(new URL(`/setup${e ? `?step=brain&e=${encodeURIComponent(e)}` : ''}`, config.PUBLIC_BASE_URL).toString())
    const [st] = q.state ? await sql<{ userId: string; codeVerifier: string }[]>`delete from oauth_states where state = ${q.state} and provider = 'chatgpt' and expires_at > now() returning user_id, code_verifier` : []
    if (q.error || !q.code || !st) return back(`ChatGPT: ${q.error_description ?? q.error ?? 'sign-in expired'}`)
    try {
      await finishChatgpt(st.userId, q.code, st.codeVerifier, q.client_id)
      return back()
    } catch (err) {
      log.warn({ err: String(err) }, 'chatgpt sign-in failed')
      return back(String((err as Error).message ?? err))
    }
  })
}

function optLink(_k: BrainKind, title: string, sub: string, href: string, on: boolean) {
  return `<a class="row brainlink" href="${href}" style="text-decoration:none;color:inherit;border:1px solid var(--line);border-radius:14px;padding:var(--space-md);display:flex;justify-content:space-between;gap:var(--space-md)"><span><b>${title}</b><small>${sub}</small></span><span>${on ? '✓' : '→'}</span></a>`
}

/** One tiny call through the user's brain to prove it works. */
export async function checkBrain(userId: string): Promise<true | string> {
  const b = await brainFor(userId)
  for await (const m of query({ prompt: 'Reply with just: ok', options: { model: b.model, tools: [], maxTurns: 1, settingSources: [], persistSession: false, env: b.env } })) {
    if (m.type === 'result') return m.subtype === 'success' && /\bok\b/i.test(m.result) ? true : m.subtype === 'success' ? m.result.slice(0, 120) : m.subtype
  }
  return 'no answer'
}
