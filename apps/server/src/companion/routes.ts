import type { FastifyInstance } from 'fastify'
import { sql } from '../db.ts'
import { token } from '../crypto.ts'
import { config } from '../config.ts'
import { authUrl, completeOAuth } from '../google/oauth.ts'
import { bindDevice } from '../ws/hub.ts'
import { esc, page, companion } from './html.ts'
import { icon, GOOGLE_G, type Service } from './icons.ts'
import { log } from '../log.ts'
import { renderAvatarSvg, examples, type AvatarDefinition } from 'open-bot-avatar'
import { GALLERY, DEFAULT_AVATAR } from '@wikshi/shared'
import { sendToUser } from '../ws/hub.ts'
import { appRoutes } from './app.ts'
import { setupRoutes } from './setup.ts'
import { syncTimezone } from '../worker.ts'
import { lensRoutes, G2_VERSION } from './lens.ts'
import { legalRoutes } from './legal.ts'
import { startAuth, finishAuth } from '../notion/mcp.ts'

const AVATARS: AvatarDefinition[] = [...(GALLERY as AvatarDefinition[]), ...examples.filter(e => !GALLERY.some(g => g.id === e.id))]

const SESSION_COOKIE = 'wk_s'

async function newSession(userId: string) {
  const id = token()
  await sql`insert into sessions (id, user_id, expires_at) values (${id}, ${userId}, now() + interval '30 days')`
  return id
}
export async function sessionUser(cookie: string | undefined) {
  if (!cookie) return null
  const [s] = await sql<{ userId: string; email: string; name: string | null; isDemo: boolean }[]>`
    select s.user_id, u.email, u.name, u.is_demo from sessions s join users u on u.id = s.user_id
    where s.id = ${cookie} and s.expires_at > now()`
  return s ?? null
}

export function companionRoutes(app: FastifyInstance) {
  app.get('/', async (req, reply) => {
    const me = await sessionUser(req.cookies[SESSION_COOKIE])
    if (me) return reply.redirect('/app')
    return reply.type('text/html').send(page('Wikshi: your work, done from Even G2', `
      <div class="field" id="field" aria-hidden="true"></div>
      <section class="hero">
        <div class="pitch">
          <h1 class="rise d1">Your G2 shows you the work. Wikshi does it.</h1>
          <p class="lede rise d2">Across Google Workspace and Notion, Wikshi gets the reply written, the meeting booked, the doc shared, the sheet and the Notion page updated, then waits on your lens. One tap sends it, and your phone stays in your pocket. Every action is checked in the app it changed, and can be undone.</p>
          <div class="actions rise d3">
            <a class="btn google" href="/signin">${GOOGLE_G}Sign in with Google</a>
            <a class="btn quiet" href="/pair">Pair my glasses</a>
            <a class="btn quiet" href="/guest">Look around as a guest</a>
          </div>
          <p class="unverified rise d3"><small>Wikshi is new, so Google shows a “hasn't verified this app” screen: tap <b>Advanced</b>, then <b>Go to app.wikshi.xyz (unsafe)</b>.</small></p>
        </div>
        <div class="scene rise d2" id="scene">
          <figure class="g2" id="g2-stage" aria-label="Even G2 glasses with Wikshi on the lens, and the screen the wearer sees floating above them">
            <canvas id="g2-canvas"></canvas>
            <div class="g2-flat" id="g2-flat" aria-hidden="true"></div>
          </figure>
        </div>
      </section>
      <section class="apps-strip" aria-labelledby="apps-h">
        <h2 id="apps-h" class="strip-h">Works inside the apps you already use</h2>
        <p class="strip-hint">Point at one to hear what you can say.</p>
        <div class="marquee">
          <div class="track">${[0, 1].map(copy => (APPS_SAY as [Service, string, string][]).map(([id, name, say], i) => `<button type="button" class="app"${copy ? ' aria-hidden="true" tabindex="-1"' : ` aria-describedby="say-${i}"`}>${icon(id, 30)}<span class="nm">${name}</span><span class="say"${copy ? '' : ` id="say-${i}"`} role="tooltip">“${say}”</span></button>`).join('')).join('')}</div>
        </div>
      </section>
      <section class="try" id="try" aria-labelledby="try-h">
        <div class="try-text">
          <h2 id="try-h">Try it on your G2</h2>
          <ol class="steps">
            <li><b>Turn on Developer Mode.</b> In the Even Realities app: Hardware → Enable Developer Mode.</li>
            <li><b>Scan this code.</b> Even Hub tab → Scan QR. Wikshi opens on your glasses.</li>
            <li><b>Pick how to start.</b> Pair it with your own Google account using the code it shows, or swipe down to look around a guest account.</li>
          </ol>
          <p class="sim"><small>No glasses? The Even Hub simulator opens it too: <code>evenhub-simulator https://app.wikshi.xyz/g/</code>. Or <a href="/guest">look around the guest account</a> here.</small></p>
        </div>
        <figure class="qr"><img src="/static/try-qr.svg" width="200" height="200" alt="QR code that opens Wikshi in the Even app: https://app.wikshi.xyz/g/"><figcaption>app.wikshi.xyz/g</figcaption></figure>
      </section>
      <script type="importmap">{"imports":{"three":"/vendor/three/three.module.min.js"}}</script>
      <script type="module" src="/static/g2.js?v=${G2_VERSION}"></script>
      <script type="module">${LANDING_JS}</script>`, { full: true, css: LANDING_CSS, site: true, head: '<link rel="modulepreload" href="/vendor/oba/dom/index.js"><link rel="preload" href="/lens/avatars.json" as="fetch" crossorigin>' }))
  })

  // Sign in with Google (setup ends by pairing the glasses).
  app.get('/signin', async (_req, reply) => {
    const state = token(24)
    await sql`insert into oauth_states (state, provider, expires_at) values (${state}, 'google', now() + interval '15 minutes')`
    return reply.redirect(authUrl(state))
  })
  // Connect Notion through Notion's hosted MCP server (OAuth with PKCE)
  app.get('/connect/notion', async (req, reply) => {
    const me = await sessionUser(req.cookies[SESSION_COOKIE])
    if (!me) return reply.redirect('/signin')
    const state = token(24)
    const { url, verifier } = await startAuth(state)
    await sql`insert into oauth_states (state, provider, user_id, code_verifier, expires_at) values (${state}, 'notion', ${me.userId}, ${verifier}, now() + interval '15 minutes')`
    return reply.redirect(url)
  })
  app.get('/oauth/notion/callback', async (req, reply) => {
    const me = await sessionUser(req.cookies[SESSION_COOKIE])
    if (!me) return reply.redirect('/signin')
    const q = req.query as { code?: string; state?: string; error?: string }
    const [st] = q.state ? await sql<{ codeVerifier: string | null }[]>`delete from oauth_states where state = ${q.state} and provider = 'notion' and user_id = ${me.userId} and expires_at > now() returning code_verifier` : []
    if (q.error || !q.code || !st?.codeVerifier) return reply.type('text/html').send(page('Notion', `<div class="stack"><h1>Notion isn't connected</h1><p>${esc(q.error === 'access_denied' ? 'You cancelled on Notion' : q.error ?? 'The link expired')}. You can try again.</p><div class="actions"><a class="btn" href="/connect/notion">Try again</a><a class="btn quiet" href="/lens">Skip for now</a></div></div>`))
    try {
      await finishAuth(me.userId, q.code, st.codeVerifier)
      return reply.redirect('/app/notion?new=1')
    } catch (err) {
      log.error({ err: String(err) }, 'notion oauth failed')
      return reply.type('text/html').send(page('Notion', `<div class="stack"><h1>Notion didn't connect</h1><p>Something went wrong on the way back from Notion.</p><div class="actions"><a class="btn" href="/connect/notion">Try again</a></div></div>`))
    }
  })

  // judges and visitors: look around a seeded demo account without signing in (they can still use their own)
  app.get('/guest', async (_req, reply) => {
    const [demo] = await sql<{ id: string }[]>`
      select u.id from users u join accounts a on a.user_id = u.id and a.provider = 'google' and a.status = 'active'
      where u.email = ${config.DEMO_ACCOUNT_EMAIL.toLowerCase()} limit 1`
    if (!demo) return reply.redirect('/')
    await sql`update users set is_demo = true where id = ${demo.id}`
    const sid = await newSession(demo.id)
    reply.setCookie(SESSION_COOKIE, sid, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.isProd, maxAge: 60 * 60 * 24 })
    return reply.redirect('/app')
  })
  app.get('/signout', async (req, reply) => {
    const sid = req.cookies[SESSION_COOKIE]
    if (sid) await sql`delete from sessions where id = ${sid}`
    reply.clearCookie(SESSION_COOKIE, { path: '/' })
    const next = (req.query as { next?: string }).next
    return reply.redirect(next === 'signin' ? '/signin' : '/')
  })

  app.get('/pair', async (req, reply) => {
    const q = req.query as { e?: string }
    const me = await sessionUser(req.cookies[SESSION_COOKIE])
    const err = q.e === 'code' ? `<p class="err" role="alert">That code isn't valid or has expired. Your glasses show a fresh one every few minutes.</p>` : ''
    return reply.type('text/html').send(page('Pair your glasses', `<div class="stack">
      ${companion({ size: 88, state: 'needs' })}
      <h1>Pair your glasses</h1>
      <p>Open Wikshi on your G2 and type the six digits it shows.</p>${err}
      <form method="post" action="/pair" class="stack">
        <input class="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="000000" aria-label="Pairing code" required autofocus>
        <button class="btn block" type="submit">${me ? 'Pair' : 'Continue with Google'}</button>
      </form>
      <small>${me ? 'Pairing these glasses to your account.' : "Next, you'll sign in with Google. Google may say it “hasn't verified this app” yet: tap Advanced, then Go to app.wikshi.xyz (unsafe). Nothing is ever sent without your tap."}</small>
    </div>`))
  })

  app.post('/pair', async (req, reply) => {
    const code = String((req.body as { code?: string })?.code ?? '').trim()
    const [pc] = await sql<{ deviceId: string }[]>`select device_id from pair_codes where code = ${code} and status = 'pending' and expires_at > now()`
    if (!pc) return reply.redirect('/pair?e=code')
    // already signed in here: pair straight away, no second Google sign-in
    const me = await sessionUser(req.cookies[SESSION_COOKIE])
    if (me) {
      await sql`update pair_codes set status = 'confirmed' where code = ${code}`
      await bindDevice(pc.deviceId, me.userId, me.isDemo)
      await sql`update users set settings = settings || '{"setupDone": true}' where id = ${me.userId}`
      return reply.type('text/html').send(page('Paired', `<div class="stack">${companion({ size: 96, state: 'done' })}<h1>Paired.</h1><p class="lede">Look up: Wikshi is on your lens.</p><div class="actions"><a class="btn" href="/lens">Open Wikshi here too</a></div></div>`))
    }
    const state = token(24)
    await sql`insert into oauth_states (state, pair_code, provider, expires_at) values (${state}, ${code}, 'google', now() + interval '15 minutes')`
    return reply.redirect(authUrl(state))
  })

  // Connect Google without a device (setup / testing).
  app.get('/connect/google', async (req, reply) => {
    const hint = (req.query as { hint?: string }).hint
    const state = token(24)
    await sql`insert into oauth_states (state, provider, expires_at) values (${state}, 'google', now() + interval '15 minutes')`
    return reply.redirect(authUrl(state, hint))
  })

  app.get('/oauth/google/callback', async (req, reply) => {
    const q = req.query as { code?: string; state?: string; error?: string }
    if (q.error || !q.code || !q.state) {
      return reply.type('text/html').send(page('Not connected', `<div class="stack"><h1>Not connected</h1><p>${esc(q.error === 'access_denied' ? 'You cancelled on the Google screen' : q.error ?? 'Google did not send a code back')}. Nothing was changed.</p><div class="actions"><a class="btn" href="/signin">Try again</a><a class="btn quiet" href="/">Home</a></div></div>`))
    }
    const [st] = await sql<{ pairCode: string | null }[]>`
      delete from oauth_states where state = ${q.state} and expires_at > now() returning pair_code`
    if (!st) return reply.code(400).type('text/html').send(page('Link expired', `<div class="stack"><h1>That link expired</h1><p>Sign-in links last 15 minutes.</p><div class="actions"><a class="btn" href="/signin">Sign in again</a></div></div>`))
    let who
    try {
      who = await completeOAuth(q.code)
    } catch (err) {
      log.error({ err }, 'google oauth failed')
      return reply.code(400).type('text/html').send(page('Sign-in failed', `<div class="stack"><h1>Google didn't let me in</h1><p>Please try again; if it keeps happening, your account may need to allow access for unverified apps.</p><div class="actions"><a class="btn" href="/signin">Try again</a></div></div>`))
    }
    let paired = ''
    if (st.pairCode) {
      const [pc] = await sql<{ deviceId: string }[]>`
        update pair_codes set status = 'confirmed' where code = ${st.pairCode} and status = 'pending' and expires_at > now()
        returning device_id`
      if (pc) {
        const demo = who.email === config.DEMO_ACCOUNT_EMAIL.toLowerCase()
        if (demo) await sql`update users set is_demo = true where id = ${who.userId}`
        await bindDevice(pc.deviceId, who.userId, demo)
        paired = `<p class="ok">Your glasses are paired too.</p>`
      } else {
        paired = `<p class="err">The pairing code expired, but your account is connected. Reopen Wikshi on your glasses to get a new code.</p>`
      }
    }
    void syncTimezone(who.userId) // greet them in their own time from the first screen
    const sid = await newSession(who.userId)
    reply.setCookie(SESSION_COOKIE, sid, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.isProd, maxAge: 60 * 60 * 24 * 30 })
    if (who.missing.length) {
      return reply.type('text/html').send(page('One more step', `<div class="stack">${companion({ size: 88, state: 'alert' })}
        <h1>Almost there</h1>
        <p class="lede">I need access to <b>${esc(who.missing.join(', '))}</b> to prepare your decisions, and that box was left unticked.</p>
        <p>On Google's second screen, tick Gmail, Calendar and Drive (or "Select all"). Nothing is ever sent, shared or booked without your tap.</p>
        <div class="actions"><a class="btn" href="/signin">Try again</a></div></div>`))
    }
    // first run (or setup unfinished): the setup flow; otherwise straight in
    const [set] = await sql<{ done: boolean }[]>`select coalesce((settings->>'setupDone')::boolean, false) as done from users where id = ${who.userId}`
    if (paired.includes('class="ok"')) await sql`update users set settings = settings || '{"setupDone": true}' where id = ${who.userId}`
    return reply.redirect(set?.done || paired.includes('class="ok"') ? '/app' : '/setup')
  })

  // Avatar picker: every open-bot-avatar definition, rendered in Wikshi green.
  app.get('/app/avatar', async (req, reply) => {
    const me = await sessionUser(req.cookies[SESSION_COOKIE])
    if (!me) return reply.redirect('/signin')
    const [u] = await sql<{ settings: { avatar?: string } }[]>`select settings from users where id = ${me.userId}`
    const current = u?.settings?.avatar ?? DEFAULT_AVATAR
    const tiles = AVATARS.map(a => `
      <form method="post" action="/app/avatar">
        <input type="hidden" name="id" value="${esc(a.id)}">
        <button type="submit" class="tile"${a.id === current ? ' aria-current="true"' : ''}>
          ${companion({ size: 72, avatar: a.id, state: a.id === current ? 'happy' : 'idle' })}
          <span>${esc(a.name)}</span>
        </button>
      </form>`).join('')
    return reply.type('text/html').send(page('Your companion', `<div class="stack">
      <h1>Pick your companion</h1>
      <p>It lives in the corner of your lens and shows what Wikshi is doing: listening, thinking, done.</p>
      <div class="tiles">${tiles}</div>
      <small>Companions from <a href="https://github.com/DominikScholz/open-bot-avatar">open-bot-avatar</a> (MIT).</small>
    </div>`, { nav: '/app/settings', wide: true, css: TILES_CSS }))
  })

  app.post('/app/avatar', async (req, reply) => {
    const me = await sessionUser(req.cookies[SESSION_COOKIE])
    if (!me) return reply.redirect('/pair')
    const id = String((req.body as { id?: string })?.id ?? '')
    if (!AVATARS.some(a => a.id === id)) return reply.code(400).send('unknown avatar')
    await sql`update users set settings = jsonb_set(settings, '{avatar}', to_jsonb(${id}::text)) where id = ${me.userId}`
    sendToUser(me.userId, { t: 'avatar.set', id })
    return reply.redirect('/app/avatar')
  })
  appRoutes(app)
  setupRoutes(app)
  lensRoutes(app)
  legalRoutes(app)

}

const APPS_SAY = [['gmail', 'Gmail', 'Forward Dana’s contract to Kevin, and send it at 8 tomorrow.'],['calendar', 'Calendar', 'I’m off Friday. Move my 3pm with Ryan to Monday.'],['meet', 'Meet', 'What did Kevin promise on yesterday’s call?'],['drive', 'Drive', 'Who can see the board deck? Take Ben off it.'],['docs', 'Docs', 'In the Arden proposal, change $40k to $45k.'],['sheets', 'Sheets', 'Mark Brightline as signed in the pipeline.'],['slides', 'Slides', 'On slide 4, change 1.8M to 2.1M.'],['tasks', 'Tasks', 'The deck task is done.'],['contacts', 'Contacts', 'Save Neel from his email signature.'],['notion', 'Notion', 'Move Arden to Won and log today’s decision.']]

const LANDING_CSS = `
.shell { position: relative }
.field { position: absolute; inset: 0; pointer-events: none; z-index: 0; overflow: hidden }
.field .oba { position: absolute; pointer-events: auto; cursor: pointer; animation: pop .35s var(--ease) both }
@keyframes pop { from { opacity: 0; transform: scale(.7) } to { opacity: 1; transform: none } }
.field .oba:hover { transform: scale(1.12); transition: transform .2s var(--ease) }
.top, main, .sitefoot { position: relative; z-index: 1 } .top, .sitefoot { pointer-events: none } .top a, .sitefoot a, .sitefoot .sf-walk { pointer-events: auto }
.hero, .apps-strip { position: relative; z-index: 1 }
.hero { display: grid; grid-template-columns: minmax(0, 1.05fr) minmax(0, 1fr); gap: var(--space-2xl); align-items: start; padding: var(--space-xl) 0 var(--space-3xl) }
.hero h1 { font-size: clamp(2.4rem, 4.4vw, 3.7rem); line-height: 1.04; margin-bottom: var(--space-lg); max-width: 15ch; text-wrap: balance }
.hero .lede { margin-bottom: var(--space-xl) }
.unverified { margin-top: var(--space-sm); max-width: 46ch }
.try { position: relative; z-index: 1; display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-2xl); align-items: center; padding: var(--space-2xl) 0 }
.try h2 { font-size: var(--t-xl); margin-bottom: var(--space-md) }
.steps { margin: 0; padding-left: 1.3em; display: flex; flex-direction: column; gap: var(--space-sm); color: var(--ink-2); max-width: 60ch }
.steps b { color: var(--ink) }
.sim { margin-top: var(--space-md) } .sim code { font-size: .92em; overflow-wrap: anywhere }
.qr { margin: 0; display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 16px; border-radius: var(--r-lg); background: oklch(0.99 0 0); box-shadow: inset 0 0 0 1px var(--line) }
.qr img { display: block; width: 200px; height: 200px } .qr figcaption { font: 500 var(--t-xs)/1 var(--f-ui); color: oklch(0.4 0.02 150) }
@media (max-width: 760px) { .try { grid-template-columns: minmax(0, 1fr) } .qr { justify-self: start } }
.btn.google { background: var(--surface); color: var(--ink); box-shadow: inset 0 0 0 1.5px var(--line-2), var(--shadow) }
.btn.google:hover { filter: none; box-shadow: inset 0 0 0 1.5px var(--accent), var(--shadow) }
.scene { position: relative; display: flex; flex-direction: column; align-items: stretch; gap: var(--space-sm) }
/* the G2 stage: no box. The glasses sit on the page itself; the render bleeds past the column and fades out at its edges */
.g2 { position: relative; margin: 0; aspect-ratio: 1 / 1 }
.g2 > canvas { position: absolute; top: -14%; left: -22%; width: 144%; height: 128%; pointer-events: none;
  -webkit-mask-image: radial-gradient(closest-side, #000 72%, transparent); mask-image: radial-gradient(closest-side, #000 72%, transparent) }
.g2-flat canvas { position: absolute; inset: 0; width: 100%; height: 100% }
.g2-flat { display: none } .g2-flat canvas { object-fit: contain; padding: 18% 8% }
body.g2-flat .g2 > canvas { display: none } body.g2-flat .g2-flat { display: block }
/* the apps, sliding past; point at one (or tap it) and it stops and says what you can ask */
.apps-strip { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; padding: var(--space-xl) 0 var(--space-2xl) }
.strip-h { font-size: var(--t-xl) }
.strip-hint { color: var(--ink-3); font-size: var(--t-sm) }
/* the strip itself runs the full window width, fading out evenly at both edges */
.apps-strip .marquee { width: 100vw; margin-left: calc(50% - 50vw) }
.marquee { width: 100%; overflow: hidden; padding: 128px 0 12px; margin-top: -104px;
  -webkit-mask-image: linear-gradient(90deg, transparent, #000 var(--pad), #000 calc(100% - var(--pad)), transparent); mask-image: linear-gradient(90deg, transparent, #000 var(--pad), #000 calc(100% - var(--pad)), transparent) }
.track { display: flex; width: max-content; animation: slide 46s linear infinite }
.marquee:hover .track, .marquee:focus-within .track { animation-play-state: paused }
@keyframes slide { to { transform: translateX(-50%) } }
.app { position: relative; display: inline-flex; align-items: center; gap: 12px; margin-right: 14px; padding: 14px 24px 14px 18px; border: 0; border-radius: 99px; cursor: default;
  background: var(--surface); color: var(--ink); box-shadow: inset 0 0 0 1.5px var(--line); font: 600 var(--t-md)/1 var(--f-ui); transition: box-shadow .2s var(--ease), transform .2s var(--ease) }
.app .svc { width: 30px; height: 30px }
.app:hover, .app:focus-visible { box-shadow: inset 0 0 0 1.5px var(--accent); transform: translateY(-2px); outline: none }
.say { position: absolute; left: 50%; bottom: calc(100% + 14px); width: max-content; max-width: 260px; padding: 12px 16px; border-radius: 16px; text-align: left;
  background: var(--ink); color: var(--bg); font: 400 var(--t-md)/1.35 var(--f-display); pointer-events: none;
  opacity: 0; transform: translate(-50%, 6px); transition: opacity .18s var(--ease), transform .18s var(--ease) }
.say::after { content: ''; position: absolute; left: 50%; top: 100%; margin-left: -7px; border: 7px solid transparent; border-top-color: var(--ink) }
.app:hover .say, .app:focus .say { opacity: 1; transform: translate(-50%, 0) }
@media (prefers-reduced-motion: reduce) { .track { animation: none; flex-wrap: wrap; width: auto; justify-content: center; row-gap: 14px } .track > [aria-hidden] { display: none } .track { justify-content: flex-start } }
@media (max-width: 760px) {
  .hero { grid-template-columns: minmax(0, 1fr); gap: var(--space-xl); padding-top: var(--space-md) }
  .scene { align-items: stretch } #hero { align-self: flex-end; margin-top: -8px }
  .say { max-width: 220px; font-size: var(--t-sm) }
}`

// The landing page's life: the hero companion acts out real moments, and every
// other companion is scattered through the page's empty space (never over text),
// looking at the pointer, wandering between states; click one to meet it.
const LANDING_JS = `
const $ = id => document.getElementById(id)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches

function ready(fn) { window.wkOba ? fn() : addEventListener('wkoba', fn, { once: true }) }

ready(async () => {
  const O = window.wkOba
  // ---- the field: everyone else, scattered through the empty space -------------------------------
  // the field covers the whole page, header and footer included
  const field = $('field'), shell = document.querySelector('.shell'), main = shell
  shell.prepend(field)
  const others = O.avatars.filter(a => a.id !== 'wikshi')
  const MOODS = ['idle', 'idle', 'idle', 'happy', 'happy', 'working', 'thinking', 'needs', 'done']
  let placed = []
  const layout = () => {
    placed.forEach(p => p.remove()); placed = []
    // the field spans the whole window width (not just the content column)
    const box = field.getBoundingClientRect()
    const W = box.width - 8, H = Math.max(box.height, innerHeight)
    const rect = el => { const r = el.getBoundingClientRect(); return { x: r.left - box.left, y: r.top - box.top, w: r.width, h: r.height } }
    const pad = (r, p) => ({ x: r.x - p, y: r.y - p, w: r.w + 2 * p, h: r.h + 2 * p })
    const keep = [...shell.querySelectorAll('.top .mark, .pitch, .apps-strip, .try, .sf-links, .sf-walk, .sf-legal')].map(el => pad(rect(el), 18))
    // the glasses: only their core is off limits (the frames and the lens text floating above them),
    // so companions can gather around them without covering anything you need to read
    const sceneEl = $('scene'), scene = sceneEl ? rect(sceneEl) : null
    const core = scene ? { x: scene.x + scene.w * 0.06, y: scene.y + scene.h * 0.14, w: scene.w * 0.86, h: scene.h * 0.76 } : null
    if (core) keep.push(core)
    const small = W < 700
    const free = (x, y, s) => !keep.some(k => x < k.x + k.w && x + s > k.x && y < k.y + k.h && y + s > k.y)
      && !placed.some(p => { const px = parseFloat(p.style.left), py = parseFloat(p.style.top), ps = parseFloat(p.style.width); return Math.hypot((px + ps / 2) - (x + s / 2), (py + ps / 2) - (y + s / 2)) < (ps + s) / 2 + 14 })
    let seed = 7
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    // the first few gather in a ring around the glasses; the rest spread over the whole page
    const ring = scene ? pad(scene, small ? 40 : 90) : null
    const RING = small ? 4 : 8
    for (const [i, a] of others.entries()) {
      const s = Math.round((small ? 34 : 46) + rnd() * (small ? 22 : 46))
      let spot = null
      for (let t = 0; t < 260 && !spot; t++) {
        const near = ring && i < RING
        const x = near ? ring.x + rnd() * (ring.w - s) : rnd() * (W - s)
        const y = near ? ring.y + rnd() * (ring.h - s) : rnd() * (H - s)
        if (x >= 0 && y >= 0 && x <= W - s && free(x, y, s)) spot = { x, y }
      }
      if (!spot) continue
      const el = document.createElement('span')
      el.className = 'oba'; el.dataset.oba = ''; el.dataset.id = a.id; el.dataset.label = ''
      el.dataset.state = MOODS[Math.floor(rnd() * MOODS.length)]
      el.style.cssText = 'left:' + spot.x + 'px;top:' + spot.y + 'px;width:' + s + 'px;height:' + s + 'px'
      el.title = a.name
      field.appendChild(el); placed.push(el)
      O.mount(el)
      el.addEventListener('pointerenter', () => O.state(el, 'happy'))
      el.addEventListener('pointerleave', () => O.state(el, el.dataset.state))
      el.addEventListener('click', () => {
        O.state(el, 'done')
      })
    }
  }
  // place them right away; again if the content reflows (fonts arriving, the window resizing)
  layout()
  let t, lastH = main.offsetHeight, lastW = main.offsetWidth
  new ResizeObserver(() => {
    // only a real reflow moves them (a font swap nudging the page by a few pixels doesn't)
    if (Math.abs(main.offsetHeight - lastH) < 60 && main.offsetWidth === lastW) return
    lastH = main.offsetHeight; lastW = main.offsetWidth
    clearTimeout(t); t = setTimeout(layout, 250)
  }).observe(main)
  // every few seconds someone in the crowd does something
  if (!reduced) setInterval(() => {
    const el = placed[Math.floor(Math.random() * placed.length)]
    if (!el || el.matches(':hover')) return
    el.dataset.state = MOODS[Math.floor(Math.random() * MOODS.length)]
    O.state(el, el.dataset.state)
  }, 1400)
})
`

const TILES_CSS = `
.tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(112px, 1fr)); gap: var(--space-sm) }
.tile { width: 100%; display: flex; flex-direction: column; align-items: center; gap: var(--space-xs); padding: var(--space-md) var(--space-xs); background: var(--surface); border: 0; border-radius: var(--r-md);
  box-shadow: inset 0 0 0 1.5px var(--line); color: var(--ink-2); font: 500 var(--t-sm)/1.2 var(--f-ui); cursor: pointer; transition: transform .2s var(--ease), box-shadow .2s var(--ease) }
.tile:hover { transform: translateY(-2px); box-shadow: inset 0 0 0 1.5px var(--line-2) }
.tile[aria-current] { box-shadow: inset 0 0 0 2px var(--accent); color: var(--accent-text); background: var(--accent-soft) }
.tile img { width: 72px; height: 72px }`
