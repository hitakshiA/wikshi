import type { FastifyInstance } from 'fastify'
import { renderAvatarSvg, examples, type AvatarDefinition } from 'open-bot-avatar'
import { GALLERY, DEFAULT_AVATAR } from '@wikshi/shared'
import { sql } from '../db.ts'
import { sessionUser } from './routes.ts'
import { FONTS, BASE_CSS, OBA_SCRIPT } from './html.ts'
import { icon } from './icons.ts'
import { readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { createRequire } from 'node:module'

/** Changes on every server start, so the landing page always loads the current g2.js. */
export const G2_VERSION = Date.now().toString(36)
const THREE_DIR = dirname(dirname(createRequire(import.meta.url).resolve('three')))
const OBA_DIST = join(dirname(createRequire(import.meta.url).resolve('open-bot-avatar/package.json')), 'dist')

// The web lens: Wikshi without glasses. The browser is just another device on
// the same WebSocket protocol as the G2 app, so cards, approvals with undo,
// streamed answers, voice (browser mic) and spoken replies all behave the same.

const AVATARS: AvatarDefinition[] = [...(GALLERY as AvatarDefinition[]), ...examples.filter(e => !GALLERY.some(g => g.id === e.id))]
const STATE: Record<string, { state: string; mood?: string }> = {
  needs: { state: 'waiting' }, think: { state: 'thinking' }, listen: { state: 'working' },
  done: { state: 'done', mood: 'happy' }, happy: { state: 'idle', mood: 'happy' }, nod: { state: 'idle', mood: 'happy' }, alert: { state: 'blocked' },
}

export function lensRoutes(app: FastifyInstance) {
  // The companion as SVG, coloured for the page theme (t=light|dark). Signed in:
  // the user's chosen avatar; ?id= shows a specific one (landing page parade).
  app.get('/lens/avatar.svg', async (req, reply) => {
    const q = req.query as { s?: string; t?: string; id?: string; size?: string }
    let id = q.id
    if (!id) {
      const me = await sessionUser(req.cookies.wk_s)
      const [u] = me ? await sql<{ settings: { avatar?: string } }[]>`select settings from users where id = ${me.userId}` : []
      id = u?.settings?.avatar ?? DEFAULT_AVATAR
    }
    const def = AVATARS.find(a => a.id === id) ?? AVATARS[0]!
    const s = STATE[String(q.s)] ?? { state: 'idle' }
    const dark = q.t === 'dark'
    const size = Math.min(256, Math.max(24, Number(q.size) || 128))
    const svg = renderAvatarSvg(def, {
      color: dark ? '#4fc764' : '#2f7a3d', eyeColor: dark ? '#0f1c14' : '#f7f5ea',
      size, state: s.state as never, mood: (s.mood ?? 'neutral') as never, time: 1.2,
    })
    return reply.type('image/svg+xml').header('cache-control', 'private, max-age=300').send(svg)
  })

  // the QR a judge scans in the Even app (Developer Mode) to open Wikshi on their own G2
  app.get('/static/try-qr.svg', async (_req, reply) => {
    const body = await readFile(join(import.meta.dirname, 'static', 'try-qr.svg'), 'utf8')
    return reply.type('image/svg+xml').header('cache-control', 'public, max-age=3600').send(body)
  })
  // the glasses app itself, hosted, for that QR (the same build the .ehpk carries, at /g/)
  const GLASSES_WEB = join(import.meta.dirname, '..', '..', 'glasses-web')
  const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2' }
  app.get('/g', async (_req, reply) => reply.redirect('/g/'))
  app.get('/g/*', async (req, reply) => {
    const rel = String((req.params as { '*': string })['*'] || 'index.html')
    if (rel.includes('..')) return reply.code(400).send('bad path')
    const file = join(GLASSES_WEB, rel)
    const body = await readFile(file).catch(() => null)
    if (!body) return reply.code(404).send('not found')
    const ext = file.slice(file.lastIndexOf('.'))
    return reply.type(TYPES[ext] ?? 'application/octet-stream').header('cache-control', rel === 'index.html' ? 'no-cache' : 'public, max-age=31536000, immutable').send(body)
  })
  // the landing page's 3D G2 (a plain module file; see static/g2.js)
  app.get('/static/g2.js', async (_req, reply) => {
    const body = await readFile(join(import.meta.dirname, 'static', 'g2.js'), 'utf8')
    return reply.type('text/javascript').header('cache-control', 'no-cache').send(body)
  })
  // the G2 model itself: Even's G2 A Grey, simplified and meshopt-compressed for the web (16 MB -> ~0.3 MB)
  app.get('/static/g2.glb', async (_req, reply) => {
    const body = await readFile(join(import.meta.dirname, 'static', 'g2.glb'))
    return reply.type('model/gltf-binary').header('cache-control', 'public, max-age=31536000, immutable').send(body)
  })
  // three.js (MIT) for the 3D G2 on the landing page: just the files the page imports.
  const THREE_FILES: Record<string, string> = {
    'three.module.min.js': join(THREE_DIR, 'build', 'three.module.min.js'),
    'RoomEnvironment.js': join(THREE_DIR, 'examples', 'jsm', 'environments', 'RoomEnvironment.js'),
    'loaders/GLTFLoader.js': join(THREE_DIR, 'examples', 'jsm', 'loaders', 'GLTFLoader.js'),
    'utils/BufferGeometryUtils.js': join(THREE_DIR, 'examples', 'jsm', 'utils', 'BufferGeometryUtils.js'),
    'libs/meshopt_decoder.module.js': join(THREE_DIR, 'examples', 'jsm', 'libs', 'meshopt_decoder.module.js'),
  }
  app.get('/vendor/three/*', async (req, reply) => {
    const f = THREE_FILES[(req.params as { '*': string })['*']]
    const body = f ? await readFile(f, 'utf8').catch(() => null) : null
    if (!body) return reply.code(404).send()
    return reply.type('text/javascript').header('cache-control', 'public, max-age=604800, immutable').send(body)
  })

  // The avatar library itself, for live companions in the browser (MIT, no dependencies).
  app.get('/vendor/oba/*', async (req, reply) => {
    const rel = (req.params as { '*': string })['*']
    if (!/^(dom\/)?[a-z]+\.js$/.test(rel)) return reply.code(404).send()
    const body = await readFile(join(OBA_DIST, rel), 'utf8').catch(() => null)
    if (!body) return reply.code(404).send()
    return reply.type('text/javascript').header('cache-control', 'public, max-age=86400').send(body)
  })
  // Every companion definition (the user's pick is marked), for mounting live avatars.
  app.get('/lens/avatars.json', async (req, reply) => {
    const me = await sessionUser(req.cookies.wk_s)
    const [u] = me ? await sql<{ settings: { avatar?: string } }[]>`select settings from users where id = ${me.userId}` : []
    return reply.header('cache-control', 'private, max-age=300').send({ mine: u?.settings?.avatar ?? DEFAULT_AVATAR, avatars: AVATARS })
  })

  // Wikshi lives on the G2: the old in-browser lens is gone, its address goes to the companion
  app.get('/lens', async (_req, reply) => reply.redirect('/app'))
  app.get('/lens/web', async (req, reply) => {
    const me = await sessionUser(req.cookies.wk_s)
    if (!me || process.env.NODE_ENV === 'production') return reply.redirect('/app')
    const icons = JSON.stringify({ gmail: icon('gmail', 16), calendar: icon('calendar', 16), drive: icon('drive', 16), notion: icon('notion', 16) })
    return reply.type('text/html').send(LENS(FONTS, BASE_CSS, icons, OBA_SCRIPT))
  })
}

const LENS_CSS = `
body { overflow-x: hidden }
.lens { width: 100%; max-width: 1040px; margin: 0 auto; padding: var(--space-md) clamp(16px, 4vw, 40px) 170px;
  display: grid; grid-template-columns: 240px minmax(0, 1fr); gap: clamp(24px, 4vw, 56px); align-items: start }
/* the companion rail */
.rail { position: sticky; top: var(--space-lg); display: flex; flex-direction: column; align-items: flex-start; gap: var(--space-md) }
.rail .companion { width: 168px !important; height: 168px !important; transition: transform .45s var(--ease) }
.rail.busy .companion { transform: scale(1.06) }
.voice { font: 400 var(--t-lg)/1.35 var(--f-display); color: var(--ink); min-height: 2.7em; max-width: 22ch }
.voice.quiet { color: var(--ink-3) }
.voice .heard { display: block; font: 500 var(--t-sm)/1.4 var(--f-ui); color: var(--ink-3); margin-bottom: 6px }
/* the stage */
.stage { min-height: 380px; display: flex; flex-direction: column; gap: var(--space-lg); animation: rise .45s var(--ease) both }
.greet { font-size: clamp(2.2rem, 4.6vw, 3.4rem); line-height: 1.04 }
.next { display: flex; align-items: baseline; gap: var(--space-sm); color: var(--ink-2); font-size: var(--t-lg) }
.next b { font: 400 var(--t-xl)/1 var(--f-display); color: var(--accent-text) }
.next .sub { display: block; font-size: var(--t-sm); color: var(--ink-3) }
.choices { display: flex; flex-direction: column; border-top: 1px solid var(--line) }
.choice { all: unset; display: flex; align-items: center; justify-content: space-between; gap: var(--space-md); padding: var(--space-lg) var(--space-xs); border-bottom: 1px solid var(--line);
  font: 500 var(--t-lg)/1.2 var(--f-ui); color: var(--ink); cursor: pointer; transition: padding .25s var(--ease), color .2s }
.choice:hover, .choice[aria-selected=true] { padding-left: var(--space-md); color: var(--accent-text) }
.choice .count { font: 400 var(--t-xl)/1 var(--f-display); color: var(--accent-text) }
.choice .go { color: var(--ink-3); font-size: var(--t-lg) }
/* a card is a prepared note */
.note { background: var(--surface); border-radius: var(--r-lg); box-shadow: var(--shadow); padding: clamp(20px, 3vw, 32px); display: flex; flex-direction: column; gap: var(--space-md) }
.note-top { display: flex; justify-content: space-between; align-items: baseline; gap: var(--space-md); font: 600 var(--t-sm)/1.3 var(--f-ui); color: var(--ink-2) }
.note-top .from { display: inline-flex; align-items: center; gap: 8px } .note-top .svc { width: 16px; height: 16px; flex: none }
.note-top .pos { font-weight: 500; color: var(--ink-3); white-space: nowrap }
.ask { font: 500 var(--t-md)/1.45 var(--f-ui); color: var(--ink-2); display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; max-width: 62ch }
.ask::before { content: '“'; font: 400 1.6em/0 var(--f-display); color: var(--accent-text); vertical-align: -0.28em; margin-right: 2px }
.draft { font: 400 1.1875rem/1.55 var(--f-ui); color: var(--ink); min-height: 4.6em; max-width: 60ch }
.draft .para { display: block } .draft .para + .para { margin-top: 0.45em }
.draft .caret { display: inline-block; width: 2px; height: 1.1em; vertical-align: -3px; background: var(--accent); margin-left: 2px; animation: blink 1s steps(2) infinite }
@keyframes blink { 50% { opacity: 0 } }
.read { display: flex; gap: 8px; align-items: baseline; font-size: var(--t-sm); color: var(--ink-3); padding-top: var(--space-sm); border-top: 1px dashed var(--line-2) }
.read::before { content: '→'; color: var(--accent-text) }
.opts { display: flex; flex-wrap: wrap; gap: 6px }
.opt { all: unset; cursor: pointer; font: 600 var(--t-sm)/1 var(--f-ui); padding: 10px 14px; border-radius: 99px; color: var(--ink-2); box-shadow: inset 0 0 0 1.5px var(--line-2); transition: background .2s, color .2s }
.opt:hover { color: var(--ink) } .opt[aria-pressed=true] { background: var(--accent-soft); color: var(--accent-text); box-shadow: none }
.note .actions { padding-top: var(--space-xs) }
/* undo */
.undo-line { font: 400 var(--t-xl)/1.2 var(--f-display) }
.track { height: 6px; border-radius: 99px; background: var(--sunk); overflow: hidden }
.track i { display: block; height: 100%; background: var(--accent); border-radius: inherit; transform-origin: left; transition: transform .1s linear }
/* answer */
.answer { font: 400 clamp(1.35rem, 2.6vw, 1.75rem)/1.4 var(--f-display); color: var(--ink); max-width: 30ch }
.you { font-size: var(--t-sm); color: var(--ink-3) }
/* ask bar */
.askbar { position: fixed; left: 0; right: 0; bottom: 0; padding: var(--space-lg) clamp(16px, 4vw, 40px) max(var(--space-lg), env(safe-area-inset-bottom));
  background: linear-gradient(to top, var(--bg) 62%, color-mix(in oklch, var(--bg) 0%, transparent)); display: flex; justify-content: center }
.askrow { width: 100%; max-width: 1040px; display: flex; gap: var(--space-sm); align-items: center }
.askrow input { flex: 1; min-width: 0; font: 500 var(--t-md)/1.2 var(--f-ui); color: var(--ink); background: var(--surface); border: 0; border-radius: 99px; padding: 17px 22px; box-shadow: var(--shadow), inset 0 0 0 1.5px var(--line); outline: none }
.askrow input:focus { box-shadow: var(--shadow), inset 0 0 0 2px var(--accent) }
.mic { all: unset; flex: none; width: 56px; height: 56px; border-radius: 50%; display: grid; place-items: center; background: var(--surface); box-shadow: var(--shadow), inset 0 0 0 1.5px var(--line); color: var(--accent-text); cursor: pointer; touch-action: none }
.mic svg { width: 22px; height: 22px }
.mic.on { background: var(--accent); color: var(--accent-ink); box-shadow: 0 0 0 8px color-mix(in oklch, var(--accent) 22%, transparent) }
.keys { display: none } .askbar:focus-within .keys { display: block }
.keys { margin-top: var(--space-xs); font-size: var(--t-xs); color: var(--ink-3) } .keys kbd { font: 600 11px/1 var(--f-ui); padding: 3px 6px; border-radius: 5px; box-shadow: inset 0 0 0 1px var(--line-2) }
.toast { position: fixed; left: 50%; bottom: 112px; transform: translate(-50%, 12px); opacity: 0; transition: all .3s var(--ease); background: var(--ink); color: var(--bg); padding: 12px 18px; border-radius: 99px; font: 500 var(--t-sm)/1.2 var(--f-ui); max-width: calc(100vw - 32px); z-index: 5 }
.toast.on { opacity: 1; transform: translate(-50%, 0) }
.sound { all: unset; cursor: pointer; font: 500 var(--t-sm)/1 var(--f-ui); color: var(--ink-2); padding: 9px 12px; border-radius: 99px }
.sound[aria-pressed=true] { background: var(--accent-soft); color: var(--accent-text) }
@media (max-width: 760px) {
  .top { padding-bottom: 0 } .nav { flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; margin-right: -8px } .nav a, .sound { padding: 8px 10px; white-space: nowrap }
  .nav a[aria-current], .nav a[href="/app/activity"] { display: none }
  .askbar { padding-top: var(--space-md) } .askrow input { padding: 14px 18px } .mic { width: 50px; height: 50px }
  .note { padding: 18px } .draft { font-size: var(--t-md); min-height: 0 }
  .lens { grid-template-columns: 1fr; gap: var(--space-lg); padding-top: 0 }
  .rail { position: static; flex-direction: row; align-items: center; gap: var(--space-md) }
  .rail .companion { width: 76px !important; height: 76px !important }
  .voice { font-size: var(--t-md); min-height: 0; max-width: none }
  .stage { min-height: 0 } .keys { display: none }
}
`

const LENS = (fonts: string, base: string, icons: string, oba: string) => String.raw`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#f7f6ee" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#121a15" media="(prefers-color-scheme: dark)">
<title>Wikshi</title>
<link rel="icon" href="/lens/avatar.svg?t=light">
${fonts}
<style>${base}${LENS_CSS}</style></head>
<body>
<header class="top"><a class="mark" href="/lens"><span class="dot" aria-hidden="true"></span>wikshi</a>
  <nav class="nav" aria-label="Main"><button class="sound" id="snd" aria-pressed="false">Turn sound on</button><a href="/lens" aria-current="page">Wikshi</a><a href="/app">Today</a><a href="/app/activity">Activity</a><a href="/app/settings">Settings</a></nav></header>
<div class="lens">
  <aside class="rail" id="rail">
    <span class="oba companion" id="av" data-oba data-state="idle" data-label="" style="width:168px;height:168px"><picture><source media="(prefers-color-scheme: dark)" srcset="/lens/avatar.svg?s=idle&t=dark&size=336"><img src="/lens/avatar.svg?s=idle&t=light&size=336" width="168" height="168" alt=""></picture></span>
    <p class="voice quiet" id="voice" aria-live="polite">Getting your day ready…</p>
  </aside>
  <main class="stage" id="stage" aria-live="polite"></main>
</div>
<div class="toast" id="toast" role="status"></div>
<div class="askbar"><div style="width:100%;max-width:1040px">
  <div class="askrow">
    <input id="q" placeholder="Ask Wikshi, or tell it what to do" autocomplete="off" aria-label="Ask Wikshi">
    <button class="mic" id="mic" aria-label="Hold to talk"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg></button>
  </div>
  <p class="keys"><kbd>Enter</kbd> do it &nbsp; <kbd>↑</kbd><kbd>↓</kbd> options &nbsp; <kbd>Esc</kbd> home</p>
</div></div>
<script>
const ICONS = ${icons}
const $ = id => document.getElementById(id)
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
// one device per tab (kept across reloads of that tab), so tabs never knock each other off
let nonce = sessionStorage.getItem('wk.tabnonce'); if (!nonce) { nonce = crypto.randomUUID(); sessionStorage.setItem('wk.tabnonce', nonce) }
let ws, screen = 'boot', home = null, card = null, variant = 0, sel = 0, answer = '', answerMode = 'screen', undoTimer
const send = m => ws && ws.readyState === 1 && ws.send(JSON.stringify(m))
const stage = html => { const el = $('stage'); el.style.animation = 'none'; void el.offsetWidth; el.style.animation = ''; el.innerHTML = html }

function connect() {
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws')
  ws.onopen = () => send({ t: 'hello', deviceNonce: nonce, app: 'web', version: '0.2.0' })
  ws.onmessage = e => handle(JSON.parse(e.data))
  ws.onclose = e => {
    if (e.code === 4000) { say('I’m open in another tab.'); stage('<div class="actions"><button class="btn" id="here">Use me here</button></div>'); $('here').onclick = connect; return }
    say('Reconnecting…', true); setTimeout(connect, 1500)
  }
}
setInterval(() => send({ t: 'ping' }), 20000)

// ---- the companion ----------------------------------------------------------------------------
function say(text, quiet, heard) { const v = $('voice'); v.className = 'voice' + (quiet ? ' quiet' : ''); v.innerHTML = (heard ? '<span class="heard">“' + esc(heard) + '”</span>' : '') + esc(text) }
let lastState = 'idle'
function avatar(state) {
  lastState = state || 'idle'
  if (window.wkOba) window.wkOba.state($('av'), lastState)
  $('rail').classList.toggle('busy', state === 'listen' || state === 'think')
}
addEventListener('wkoba', () => window.wkOba.state($('av'), lastState))
function toast(t) { const el = $('toast'); el.textContent = t; el.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('on'), 3200) }

// ---- home ---------------------------------------------------------------------------------------
function renderHome() {
  screen = 'home'; card = null
  if (!home) return
  const [part] = home.greeting.replace(/^demo · /, '').split(' · ')
  const h = home.hero
  const choices = home.suggestions.map((s, i) => {
    const m = /^(\d+) (.*)$/.exec(s.label)
    return '<button class="choice" role="option" data-i="' + i + '" aria-selected="' + (i === sel) + '">' +
      (m ? '<span><span class="count">' + m[1] + '</span> ' + esc(m[2]) + '</span>' : '<span>' + esc(s.label.charAt(0).toUpperCase() + s.label.slice(1)) + '</span>') + '<span class="go">→</span></button>'
  }).join('')
  stage('<h1 class="greet">' + esc(part.charAt(0).toUpperCase() + part.slice(1)) + '.</h1>' +
    (h ? '<p class="next"><b>' + esc(h.big) + '</b><span>' + esc(h.label) + (h.sub ? '<span class="sub">' + esc(h.sub) + '</span>' : '') + '</span></p>' : '') +
    '<div class="choices" role="listbox" aria-label="What next">' + choices + '</div>')
  $('stage').querySelectorAll('.choice').forEach(b => b.onclick = () => { sel = +b.dataset.i; tapHome() })
  if (!answer) say(home.waiting ? 'I prepared these while you were busy. Start whenever you like.' : 'All clear for now. Ask me anything.', !home.waiting)
}
function tapHome() {
  const s = home && home.suggestions[sel]
  if (!s) return
  if (s.id === 'ask') return $('q').focus()
  send({ t: 'gesture', g: 'tap', screen: 'home', suggestionId: s.id })
}

// ---- a card ------------------------------------------------------------------------------------
function renderCard(c, pos) {
  if (!card || card.id !== c.id) variant = 0
  screen = 'card'; card = c
  const lines = { reply: 'I drafted this in your voice. Send it, or pick another version.', schedule: 'These times work for both of you. I’ll hold the slot when you send.',
    rsvp: 'I checked your calendar for this one.', conflict: 'Two things overlap. Here’s the gentlest fix.', brief: 'Your next meeting, in a glance.', followup_pack: 'Your follow-up is ready: recap and tasks.',
    nudge: 'They’re late on something. A friendly nudge?', owe: 'This one is yours to deliver. I drafted it.', comment: 'Someone mentioned you in a doc.', fyi: 'Nothing to answer here. Clear it in one tap.' }
  if (!answer) say(lines[c.type] || 'Here’s what I prepared.')
  const labels = ['as drafted', ...c.variants.map(v => v.label)]
  stage('<article class="note">' +
    '<div class="note-top"><span class="from">' + [...new Set((c.sources || []).map(x => x.kind))].map(k => ICONS[k] || '').join('') + esc(c.title) + '</span><span class="pos">' + pos.index + ' of ' + pos.total + '</span></div>' +
    (c.quote ? '<p class="ask">' + esc(c.quote.replace(/^["“]|["”]$/g, '')) + '</p>' : '') +
    '<div class="draft" id="draft"></div>' +
    (c.readback ? '<p class="read">' + esc(c.readback) + '</p>' : '') +
    (labels.length > 1 ? '<div class="opts" role="group" aria-label="Options">' + labels.map((l, i) => '<button class="opt" data-i="' + i + '" aria-pressed="' + (i === variant) + '">' + esc(l) + '</button>').join('') + '</div>' : '') +
    '<div class="actions"><button class="btn" id="go">' + esc(c.primary.label) + '</button><button class="btn quiet" id="skip">Not now</button><button class="btn quiet" id="hm">Home</button></div>' +
    '</article>')
  const text = (c.draft || '').replace(/\n{2,}/g, '\n').trim(); let i = 0; const d = $('draft'); const g = ++renderCard.gen
  const paras = t => t.split('\n').map(p => '<span class="para">' + esc(p) + '</span>').join('')
  const type = () => { if (g !== renderCard.gen) return; d.innerHTML = paras(text.slice(0, i)) + (i < text.length ? '<span class="caret"></span>' : ''); if (i < text.length) { i += 3; setTimeout(type, 14) } }
  type()
  $('go').onclick = () => send({ t: 'gesture', g: 'tap', screen: 'card', cardId: c.id })
  $('skip').onclick = () => go(c.variants.length + 1, true)
  $('hm').onclick = () => send({ t: 'gesture', g: 'double', screen: 'card', cardId: c.id })
  $('stage').querySelectorAll('.opt').forEach(b => b.onclick = () => go(+b.dataset.i))
}
renderCard.gen = 0
function go(target, thenTap) {
  if (!card) return
  const n = card.variants.length + 2
  let steps = ((target - variant) % n + n) % n
  while (steps-- > 0) { send({ t: 'gesture', g: 'down', screen: 'card', cardId: card.id }); variant = (variant + 1) % n }
  if (thenTap) setTimeout(() => card && send({ t: 'gesture', g: 'tap', screen: 'card', cardId: card.id }), 250)
}
function renderUndo(label, ms) {
  screen = 'undo'
  stage('<p class="undo-line">' + esc(label.charAt(0).toUpperCase() + label.slice(1)) + '</p><div class="track"><i id="ub"></i></div><div class="actions"><button class="btn ghost" id="un">Undo</button></div>')
  $('un').onclick = () => send({ t: 'gesture', g: 'tap', screen: 'undo' })
  const t0 = Date.now(); clearInterval(undoTimer)
  undoTimer = setInterval(() => { const left = Math.max(0, ms - (Date.now() - t0)); const b = $('ub'); if (b) b.style.transform = 'scaleX(' + left / ms + ')'; if (!left) clearInterval(undoTimer) }, 80)
}

// ---- answers --------------------------------------------------------------------------------------
function answerStart(q, mode) {
  answer = ''; answerMode = mode
  if (mode === 'screen') {
    screen = 'answer'
    stage('<p class="you">You asked: “' + esc(q) + '”</p><p class="answer" id="ans"><span class="caret"></span></p><div class="actions"><button class="btn ghost" id="hm">Back home</button></div>')
    $('hm').onclick = () => { answer = ''; send({ t: 'gesture', g: 'double', screen: 'answer' }) }
  }
}
function answerShow(done) {
  if (answerMode === 'screen') { const a = $('ans'); if (a) a.innerHTML = esc(answer) + (done ? '' : '<span class="caret"></span>') }
  else say(answer || '…')
  if (done && answerMode === 'screen') say('', true)
}

function handle(m) {
  switch (m.t) {
    case 'error': if (m.text === 'signin') location.href = '/signin'; else toast(m.text); break
    case 'home': home = m.view; if (screen === 'home' || screen === 'boot' || screen === 'result') renderHome(); break
    case 'card.show': renderCard(m.card, m.position); break
    case 'card.clear': renderHome(); break
    case 'undo.start': renderUndo(m.label, m.ms); break
    case 'result': screen = 'result'; say(m.ok ? m.text.charAt(0).toUpperCase() + m.text.slice(1) + '.' : 'That didn’t go through: ' + m.text); break
    case 'avatar': avatar(m.state); break
    case 'avatar.set': if (window.wkOba) window.wkOba.avatar($('av'), m.id); avatar('happy'); break
    case 'toast': toast(m.text); break
    case 'listen.partial': say('Listening…', true, m.text); break
    case 'listen.final': if (m.text) say('Thinking…', true, m.text); break
    case 'answer.status': say(m.text.charAt(0).toUpperCase() + m.text.slice(1), true); break
    case 'answer.start': answerStart(m.question, m.mode); break
    case 'answer.delta': answer += m.text; answerShow(false); break
    case 'answer.reset': answer = ''; answerShow(false); break
    case 'answer.end': answerShow(true); if (m.followUp) { $('q').placeholder = 'Your answer…'; $('q').focus() } break
    case 'speak.chunk': play(m.pcm); break
    case 'speak.stop': stopAudio(); break
    case 'listen.close': micOff(); break
  }
}

// ---- typing and keys ----------------------------------------------------------------------------
$('q').addEventListener('keydown', e => {
  if (e.key !== 'Enter' || !e.target.value.trim()) return
  stopAudio(); send({ t: 'voice.text', text: e.target.value.trim() }); say('Thinking…', true, e.target.value.trim()); e.target.value = ''; $('q').placeholder = 'Ask Wikshi, or tell it what to do'
})
document.addEventListener('keydown', e => {
  if (e.target === $('q') || e.target.tagName === 'BUTTON' && e.key === 'Enter') return
  if (e.key === 'Enter') { if (screen === 'home') tapHome(); else if (card && screen === 'card') send({ t: 'gesture', g: 'tap', screen, cardId: card.id }); else if (screen === 'undo') send({ t: 'gesture', g: 'tap', screen: 'undo' }) }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    if (screen === 'home' && home) { sel = (sel + (e.key === 'ArrowDown' ? 1 : home.suggestions.length - 1)) % home.suggestions.length; renderHome() }
    else if (card) { const n = card.variants.length + 2; send({ t: 'gesture', g: e.key === 'ArrowDown' ? 'down' : 'up', screen: 'card', cardId: card.id }); variant = (variant + (e.key === 'ArrowDown' ? 1 : n - 1)) % n }
  }
  if (e.key === 'Escape') { answer = ''; send({ t: 'gesture', g: 'double', screen, cardId: card && card.id }) }
})

// ---- voice: hold the mic (16 kHz PCM, same as the glasses) ------------------------------------
let mic = null
async function micOn(mode) {
  if (mic) return
  stopAudio()
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } })
    const ctx = new AudioContext({ sampleRate: 16000 })
    const src = ctx.createMediaStreamSource(stream)
    const proc = ctx.createScriptProcessor(2048, 1, 1)
    proc.onaudioprocess = e => {
      const f = e.inputBuffer.getChannelData(0), b = new Int16Array(f.length)
      for (let i = 0; i < f.length; i++) b[i] = Math.max(-1, Math.min(1, f[i])) * 0x7fff
      let s = ''; const u = new Uint8Array(b.buffer); for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i])
      send({ t: 'audio.chunk', pcm: btoa(s) })
    }
    src.connect(proc); proc.connect(ctx.destination)
    mic = { stream, ctx, mode }
    $('mic').classList.add('on'); say('Listening…', true)
    send({ t: 'audio.start', mode })
  } catch { toast('The microphone isn’t available here. Type instead.') }
}
function micOff(sendEnd) {
  if (!mic) return
  mic.stream.getTracks().forEach(t => t.stop()); mic.ctx.close()
  if (sendEnd) send({ t: 'audio.end' })
  mic = null; $('mic').classList.remove('on')
}
$('mic').addEventListener('pointerdown', e => { e.preventDefault(); micOn('hold') })
$('mic').addEventListener('pointerup', () => micOff(true))
$('mic').addEventListener('pointerleave', () => mic && mic.mode === 'hold' && micOff(true))

// ---- spoken replies (24 kHz PCM) --------------------------------------------------------------
let out = null, nextAt = 0, carry = null, live = []
$('snd').onclick = async () => {
  if (out) { stopAudio(); out.close(); out = null; $('snd').textContent = 'Turn sound on'; $('snd').setAttribute('aria-pressed', 'false'); send({ t: 'voice.out', enabled: false }); return }
  out = new AudioContext(); await out.resume(); $('snd').textContent = 'Turn sound off'; $('snd').setAttribute('aria-pressed', 'true'); send({ t: 'voice.out', enabled: true })
}
function play(b64) {
  if (!out) return
  const bin = atob(b64); let bytes = carry === null ? [] : [carry]
  for (let i = 0; i < bin.length; i++) bytes.push(bin.charCodeAt(i))
  carry = bytes.length % 2 ? bytes.pop() : null
  const n = bytes.length >> 1; if (!n) return
  const buf = out.createBuffer(1, n, 24000), ch = buf.getChannelData(0)
  for (let i = 0; i < n; i++) ch[i] = ((bytes[2 * i] | (bytes[2 * i + 1] << 8)) << 16 >> 16) / 32768
  const s = out.createBufferSource(); s.buffer = buf; s.connect(out.destination)
  nextAt = Math.max(nextAt, out.currentTime + 0.04); s.start(nextAt); nextAt += buf.duration
  live.push(s); s.onended = () => { live = live.filter(x => x !== s) }
}
function stopAudio() { live.forEach(s => { try { s.stop() } catch {} }); live = []; nextAt = 0; carry = null }

connect()
</script>
${oba}
</body></html>`
