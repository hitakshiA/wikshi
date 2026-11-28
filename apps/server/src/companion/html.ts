// The web side of Wikshi: one small design system for every server-rendered
// page (sign-in, pairing, settings, activity). Design context
// lives in /.impeccable.md: warm, companionable, crisp; the avatar is the star;
// light and dark follow the system; the G2 green is the one accent.

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
export { esc }

/**
 * The user's companion, live (open-bot-avatar in the browser: follows the
 * pointer, moves between states). The image inside is the no-JS fallback.
 */
export function companion(opts: { state?: string; size: number; cls?: string; alt?: string; id?: string; avatar?: string }) {
  const q = `s=${encodeURIComponent(opts.state ?? 'idle')}${opts.avatar ? `&id=${encodeURIComponent(opts.avatar)}` : ''}`
  return `<span class="oba ${opts.cls ?? ''}"${opts.id ? ` id="${opts.id}"` : ''} data-oba data-state="${esc(opts.state ?? 'idle')}"${opts.avatar ? ` data-id="${esc(opts.avatar)}"` : ''} data-label="${esc(opts.alt ?? '')}" style="width:${opts.size}px;height:${opts.size}px">
    <picture><source media="(prefers-color-scheme: dark)" srcset="/lens/avatar.svg?${q}&t=dark&size=${opts.size * 2}"><img src="/lens/avatar.svg?${q}&t=light&size=${opts.size * 2}" width="${opts.size}" height="${opts.size}" alt="${esc(opts.alt ?? '')}"></picture>
  </span>`
}

/**
 * Mounts every [data-oba] element as a live avatar and exposes window.wkOba so
 * pages can change a companion's state or avatar as things happen.
 */
export const OBA_SCRIPT = `<script type="module">
import { mountAvatar } from '/vendor/oba/dom/index.js'
const MAP = { needs: ['waiting'], waiting: ['waiting'], think: ['thinking'], thinking: ['thinking'], listen: ['working'], working: ['working'],
  done: ['done', 'happy'], happy: ['idle', 'happy'], nod: ['idle', 'happy'], alert: ['blocked'], blocked: ['blocked'], idle: ['idle'], blink: ['idle'], sleep: ['idle'] }
const res = await fetch('/lens/avatars.json').catch(() => null)
if (res && res.ok) {
  const { mine, avatars } = await res.json()
  const byId = Object.fromEntries(avatars.map(a => [a.id, a]))
  const live = new Map()
  const mount = el => {
    const def = byId[el.dataset.id || mine] || byId[mine] || avatars[0]
    const [state, mood] = MAP[el.dataset.state || 'idle'] || ['idle']
    el.replaceChildren()
    const a = mountAvatar(el, { definition: def, color: 'var(--accent)', eyeColor: 'var(--accent-ink)', state, mood: mood || 'neutral',
      followPointer: el.dataset.follow !== 'off', depth: Number(el.dataset.depth || 6), label: el.dataset.label || '' })
    live.set(el, a)
    return a
  }
  document.querySelectorAll('[data-oba]').forEach(mount)
  window.wkOba = {
    byId, mine, avatars, mount, live,
    state(el, s) { const a = live.get(el); if (!a) return; const [state, mood] = MAP[s] || ['idle']; a.update({ state, mood: mood || 'neutral' }) },
    avatar(el, id) { const a = live.get(el); if (a && byId[id]) a.update({ definition: byId[id] }) },
  }
  dispatchEvent(new Event('wkoba'))
}
</script>`

export const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Hanken+Grotesk:wght@400;500;600;700&family=Young+Serif&display=swap" rel="stylesheet">`

/** Tokens and base components shared by every page. */
export const BASE_CSS = `
:root {
  color-scheme: light dark;
  /* warm paper, tinted toward the lens green */
  --bg: oklch(0.975 0.009 110);
  --surface: oklch(0.993 0.005 110);
  --sunk: oklch(0.95 0.012 115);
  --ink: oklch(0.25 0.025 150);
  --ink-2: oklch(0.46 0.022 145);
  --ink-3: oklch(0.6 0.018 140);
  --line: oklch(0.9 0.012 125);
  --line-2: oklch(0.84 0.016 130);
  --accent: oklch(0.56 0.16 147);       /* the lens green, deepened for paper */
  --accent-ink: oklch(0.985 0.02 140);
  --accent-soft: oklch(0.93 0.05 145);
  --accent-text: oklch(0.42 0.12 148);
  --warn: oklch(0.55 0.15 40);
  --warn-soft: oklch(0.94 0.04 50);
  --shadow: 0 1px 0 oklch(0.88 0.015 125), 0 10px 30px -18px oklch(0.35 0.05 140 / 0.35);

  --f-display: 'Young Serif', ui-serif, Georgia, serif;
  --f-ui: 'Hanken Grotesk', ui-sans-serif, system-ui, sans-serif;
  --t-xs: 0.8125rem; --t-sm: 0.9375rem; --t-md: 1.0625rem; --t-lg: 1.375rem; --t-xl: 1.875rem; --t-2xl: 2.625rem;
  --space-2xs: 4px; --space-xs: 8px; --space-sm: 12px; --space-md: 16px; --space-lg: 24px; --space-xl: 32px; --space-2xl: 48px; --space-3xl: 72px;
  --r-sm: 10px; --r-md: 16px; --r-lg: 24px;
  --ease: cubic-bezier(0.22, 1, 0.36, 1);
}
@media (prefers-color-scheme: dark) {
  :root {
    /* the lens at night: deep green-black, light text, the green glows a little */
    --bg: oklch(0.17 0.014 155);
    --surface: oklch(0.205 0.016 155);
    --sunk: oklch(0.15 0.012 155);
    --ink: oklch(0.95 0.012 125);
    --ink-2: oklch(0.78 0.02 135);
    --ink-3: oklch(0.62 0.02 140);
    --line: oklch(0.29 0.018 155);
    --line-2: oklch(0.36 0.02 155);
    --accent: oklch(0.8 0.19 145);
    --accent-ink: oklch(0.2 0.04 150);
    --accent-soft: oklch(0.3 0.06 150);
    --accent-text: oklch(0.84 0.16 145);
    --warn: oklch(0.78 0.13 45);
    --warn-soft: oklch(0.3 0.05 45);
    --shadow: 0 1px 0 oklch(0.25 0.018 155), 0 14px 34px -20px oklch(0 0 0 / 0.7);
  }
}
* { box-sizing: border-box }
html { -webkit-text-size-adjust: 100%; overflow-x: clip }
body { margin: 0; background: var(--bg); color: var(--ink); font: 400 var(--t-md)/1.55 var(--f-ui); font-feature-settings: 'ss01', 'tnum' 0; -webkit-font-smoothing: antialiased }
a { color: var(--accent-text); text-underline-offset: 3px }
h1, h2, .display { font-family: var(--f-display); font-weight: 400; letter-spacing: -0.01em; line-height: 1.12; margin: 0 }
h1 { font-size: var(--t-2xl) } h2 { font-size: var(--t-xl) }
h3 { font: 600 var(--t-md)/1.3 var(--f-ui); margin: 0 }
p { margin: 0; color: var(--ink-2); max-width: 62ch }
small, .meta { font-size: var(--t-sm); color: var(--ink-3) }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; border-radius: 6px }

/* shell */
.shell { min-height: 100dvh; display: flex; flex-direction: column }
.shell > main { flex: 1 0 auto }
.top { display: flex; align-items: center; justify-content: space-between; gap: var(--space-md); padding: var(--space-md) clamp(16px, 4vw, 40px); min-width: 0 }
.top .mark { flex: none } .top.center { justify-content: center } .top .nav { min-width: 0; justify-content: flex-end }
body { overflow-x: clip }
.mark { display: inline-flex; align-items: center; gap: 10px; color: var(--ink); text-decoration: none; font: 400 var(--t-lg)/1 var(--f-display) }
.mark .dot { width: 26px; height: 26px; border-radius: 50%; border: 2.5px solid var(--accent); position: relative }
.mark .dot::before, .mark .dot::after { content: ''; position: absolute; top: 7px; width: 3px; height: 7px; border-radius: 2px; background: var(--accent) }
.mark .dot::before { left: 6px } .mark .dot::after { right: 6px }
.nav { display: flex; gap: 2px; flex-wrap: wrap }
@media (max-width: 560px) { .nav { flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none } .nav a { padding: 8px 10px; white-space: nowrap } }
.nav a { color: var(--ink-2); text-decoration: none; font: 500 var(--t-sm)/1 var(--f-ui); padding: 9px 12px; border-radius: 99px }
.nav a:hover { background: var(--sunk); color: var(--ink) }
.nav a[aria-current] { background: var(--accent-soft); color: var(--accent-text) }
.nav { align-items: center }
.guestbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-sm) var(--space-md); margin: 0 clamp(16px, 4vw, 40px); padding: 12px 16px; border-radius: var(--r-md); background: var(--accent-soft); color: var(--accent-text); font-size: var(--t-sm) }
.guestbar .btn { min-height: 40px; padding: 0 16px; font-size: var(--t-sm) }
.acct { position: relative; margin-left: 6px }
.acct summary { list-style: none; cursor: pointer; border-radius: 99px; padding: 3px }
.acct summary::-webkit-details-marker { display: none }
.acct .ini { display: grid; place-items: center; width: 32px; height: 32px; border-radius: 50%; background: var(--accent-soft); color: var(--accent-text); font: 600 var(--t-sm)/1 var(--f-ui) }
.acct summary:hover .ini, .acct[open] .ini { box-shadow: 0 0 0 2px var(--accent) }
.acct .menu { position: absolute; right: 0; top: calc(100% + 8px); z-index: 20; min-width: 240px; display: flex; flex-direction: column; padding: 6px; background: var(--surface); border-radius: var(--r-md); box-shadow: inset 0 0 0 1px var(--line), var(--shadow) }
.acct .menu .who { display: flex; flex-direction: column; gap: 2px; padding: 10px 12px 12px; border-bottom: 1px solid var(--line); margin-bottom: 6px; min-width: 0 }
.acct .menu .who small { overflow: hidden; text-overflow: ellipsis }
.acct .menu a { display: block; padding: 10px 12px; border-radius: var(--r-sm); color: var(--ink); text-decoration: none; font: 500 var(--t-sm)/1.2 var(--f-ui) }
.acct .menu a:hover { background: var(--sunk) }
.acct .menu a.out { color: var(--warn) }
@media (max-width: 560px) { .nav { overflow: visible } .acct .menu { position: fixed; right: 12px; top: 60px } }
.wrap { width: 100%; max-width: 720px; margin: 0 auto; padding: var(--space-lg) clamp(16px, 4vw, 40px) var(--space-3xl) }
.wrap.narrow { max-width: 480px }
.wrap.full { max-width: 1120px }
ul.list { list-style: none; padding: 0; margin: 0 }
.foot { padding: var(--space-lg) clamp(16px, 4vw, 40px); display: flex; gap: var(--space-md); font-size: var(--t-xs); color: var(--ink-3) }
.foot a { color: var(--ink-3) }
.stack { display: flex; flex-direction: column; gap: var(--space-md) }
.lede { font-size: var(--t-lg); color: var(--ink-2); line-height: 1.45 }

/* buttons: one primary per screen */
.btn, button.btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 50px; padding: 0 22px; border-radius: 99px; border: 0;
  background: var(--accent); color: var(--accent-ink); font: 600 var(--t-md)/1 var(--f-ui); text-decoration: none; cursor: pointer;
  transition: transform .2s var(--ease), filter .2s var(--ease) }
.btn:hover { filter: brightness(1.05) } .btn:active { transform: scale(0.98) }
.btn.ghost, button.ghost { background: transparent; color: var(--ink); box-shadow: inset 0 0 0 1.5px var(--line-2) }
.btn.ghost:hover { background: var(--sunk); filter: none }
.btn.quiet { background: transparent; color: var(--ink-2); min-height: 40px; padding: 0 12px }
.btn.block { width: 100% }
.btn.danger { background: transparent; color: var(--warn); box-shadow: inset 0 0 0 1.5px color-mix(in oklch, var(--warn) 45%, transparent) }
.actions { display: flex; flex-wrap: wrap; gap: var(--space-sm); align-items: center }

/* lists and rows */
.list { border-top: 1px solid var(--line) }
.row, .item { display: flex; justify-content: space-between; align-items: baseline; gap: var(--space-md); padding: var(--space-md) 0; border-bottom: 1px solid var(--line) }
.item { flex-direction: column; align-items: stretch; gap: 4px }
.item b, .row b { font-weight: 600; color: var(--ink) }
.tag { display: inline-flex; align-items: center; gap: 6px; font: 600 var(--t-xs)/1 var(--f-ui); padding: 6px 10px; border-radius: 99px; background: var(--sunk); color: var(--ink-2); white-space: nowrap }
.tag.ok { background: var(--accent-soft); color: var(--accent-text) }
.tag.bad { background: var(--warn-soft); color: var(--warn) }
.ok { color: var(--accent-text) } .err { color: var(--warn) }
.panel { background: var(--surface); border-radius: var(--r-lg); box-shadow: var(--shadow); padding: var(--space-lg) }
pre { white-space: pre-wrap; font: 400 var(--t-md)/1.55 var(--f-ui); color: var(--ink); background: var(--sunk); border-radius: var(--r-md); padding: var(--space-md); margin: var(--space-xs) 0 }

/* forms */
label.set { display: flex; justify-content: space-between; align-items: center; gap: var(--space-lg); padding: var(--space-md) 0; border-bottom: 1px solid var(--line) }
label.set small { display: block; margin-top: 2px }
label.set > span { flex: 1; min-width: 0 } label.set select, label.set input { flex: none }
.row > :first-child { min-width: 0 }
@media (max-width: 560px) { label.set { flex-wrap: wrap; gap: var(--space-sm) } .row { flex-wrap: wrap } }
select, input[type=text], input[inputmode], input:not([type]) { font: 500 var(--t-md)/1.2 var(--f-ui); color: var(--ink); background: var(--surface); border: 1.5px solid var(--line-2); border-radius: var(--r-sm); padding: 12px 14px; outline: none }
select:focus, input:focus { border-color: var(--accent) }
input.code { width: 100%; font: 400 2.25rem/1 var(--f-display); letter-spacing: 0.3em; text-align: center; padding: 18px; font-variant-numeric: tabular-nums }
input[type=checkbox] { width: 24px; height: 24px; accent-color: var(--accent) }

/* the companion */
.oba { display: inline-block; flex: none; position: relative } .oba img { display: block; width: 100%; height: 100% }
.oba canvas, .oba svg { display: block; width: 100% !important; height: 100% !important }
@keyframes breathe { 0%, 100% { transform: translateY(0) } 50% { transform: translateY(-4px) } }
@keyframes rise { from { opacity: 0; transform: translateY(10px) } to { opacity: 1; transform: none } }
.rise { animation: rise .6s var(--ease) both } .rise.d1 { animation-delay: .08s } .rise.d2 { animation-delay: .16s } .rise.d3 { animation-delay: .24s }
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important } }
`

/**
 * A full page in the Wikshi shell. `nav` marks a signed-in page (shows the app
 * navigation, with `current` highlighted); `wide` gives room for richer layouts.
 */
export function page(title: string, body: string, opts: { nav?: string; wide?: boolean; full?: boolean; css?: string; user?: { name: string | null; email: string; guest?: boolean }; site?: boolean; head?: string } = {}) {
  const items: [string, string][] = [['/app', 'Today'], ['/app/activity', 'Activity'], ['/app/settings', 'Settings']]
  // signed in: the account menu sits at the end of the nav, so signing out is always one click away
  const u = opts.user
  const initial = (u?.name || u?.email || '?').trim()[0]!.toUpperCase()
  const acct = u ? `<details class="acct"><summary aria-label="Account: ${esc(u.name || u.email)}"><span class="ini" aria-hidden="true">${esc(initial)}</span></summary>
    <div class="menu" role="menu"><div class="who"><b>${esc(u.name || u.email.split('@')[0]!)}</b><small>${esc(u.email)}</small></div>
    <a role="menuitem" href="/app/settings">Settings</a><a role="menuitem" href="/app/privacy">Privacy and your data</a><a role="menuitem" class="out" href="/signout">Sign out</a></div></details>` : ''
  const nav = opts.nav !== undefined
    ? `<nav class="nav" aria-label="Main">${items.map(([h, l]) => `<a href="${h}"${h === opts.nav ? ' aria-current="page"' : ''}>${l}</a>`).join('')}${acct}</nav>`
    : ''
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#f7f6ee" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#121a15" media="(prefers-color-scheme: dark)">
<title>${esc(title)} · Wikshi</title>
<link rel="icon" href="/lens/avatar.svg?t=light">
${FONTS}${opts.head ?? ''}
<style>${BASE_CSS}${opts.site ? SITE_FOOT_CSS : ''}${opts.css ?? ''}</style></head>
<body><div class="shell">
<header class="top"><a class="mark" href="/"><span class="dot" aria-hidden="true"></span>wikshi</a>${nav}</header>
${u?.guest ? `<div class="guestbar" role="note"><span><b>Guest demo.</b> You're looking around a sample account: approve cards, try voice, nothing reaches real people.</span><a class="btn sm" href="/signout?next=signin">Use my own Google account</a></div>` : ''}
<main class="wrap${opts.full ? ' full' : opts.wide ? '' : ' narrow'}">${body}</main>
${opts.site ? siteFoot() : '<footer class="foot"><a href="/privacy">Privacy</a><a href="/terms">Terms</a><span>Nothing is sent, shared or booked without your tap.</span></footer>'}
</div>${OBA_SCRIPT}</body></html>`
}

/** The public pages' footer: big links on the left, the companions out for a walk on the right. */
const WALKERS = ['bunny', 'cloud', 'star', 'cat', 'bull', 'ghost']
export function siteFoot() {
  const year = new Date().getFullYear()
  return `<footer class="sitefoot">
  <div class="sf-main">
    <nav class="sf-links" aria-label="Site">
      <a href="/signin">Sign in</a><a href="/pair">Pair your glasses</a><a href="/privacy">Privacy</a><a href="/privacy#keeps">Your data</a><a href="/terms">Terms</a>
    </nav>
    <div class="sf-walk" aria-hidden="true">${WALKERS.map((id, i) => `<span class="walker w${i}">${companion({ size: 64 + (i % 3) * 14, avatar: id, state: i % 2 ? 'happy' : 'idle' })}<i class="shade"></i></span>`).join('')}</div>
  </div>
  <div class="sf-legal"><span>© ${year} Wikshi</span><span>Nothing is sent, shared or booked without your tap.</span></div>
</footer>`
}
export const SITE_FOOT_CSS = `
/* public pages: header, content and footer sit in ONE container, so every left edge (logo, headline,
   section titles, footer links, copyright) and every right edge line up */
:root { --pad: clamp(16px, 4vw, 40px); --page: 1240px }
.top, main.wrap, main.wrap.full, .sitefoot { width: 100%; max-width: calc(var(--page) + 2 * var(--pad)); margin-inline: auto; padding-inline: var(--pad) }
main.wrap > .legal, main.wrap > .stack { max-width: 720px }
.sitefoot { position: relative; z-index: 1; padding-top: var(--space-3xl); padding-bottom: var(--space-xl); display: flex; flex-direction: column; gap: var(--space-2xl) }
.sf-main { display: grid; grid-template-columns: minmax(12rem, auto) minmax(0, 1fr); gap: var(--space-2xl); align-items: center }
.sf-links { display: flex; flex-direction: column; gap: 6px }
.sf-links a { font: 700 clamp(1.5rem, 2.4vw, 2rem)/1.25 var(--f-ui); letter-spacing: -0.02em; color: var(--ink); text-decoration: none; width: fit-content }
.sf-links a:hover { color: var(--accent-text) }
.sf-walk { position: relative; height: 260px }
.walker { position: absolute; display: flex; flex-direction: column; align-items: center; animation: amble 14s ease-in-out infinite alternate }
.walker .oba { animation: waddle .7s ease-in-out infinite alternate; transform-origin: 50% 100% }
.walker .shade { display: block; width: 70%; height: 10px; margin-top: 4px; border-radius: 50%; background: radial-gradient(closest-side, color-mix(in oklch, var(--ink) 16%, transparent), transparent) }
.w0 { left: 4%; top: 18% } .w1 { left: 20%; top: 44%; animation-duration: 17s } .w2 { left: 38%; top: 8%; animation-duration: 12s; animation-direction: alternate-reverse }
.w3 { left: 52%; top: 52%; animation-duration: 19s } .w4 { left: 68%; top: 14%; animation-duration: 15s; animation-direction: alternate-reverse } .w5 { left: 84%; top: 46%; animation-duration: 13s }
.w1 .oba, .w3 .oba, .w5 .oba { animation-delay: -.35s }
@keyframes amble { from { translate: -24px 0 } to { translate: 24px 0 } }
@keyframes waddle { from { transform: translateY(0) rotate(-4deg) } to { transform: translateY(-6px) rotate(4deg) } }
.sf-legal { display: flex; flex-wrap: wrap; gap: var(--space-xs) var(--space-lg); justify-content: space-between; font: 500 var(--t-sm)/1.4 var(--f-ui); color: var(--ink-3); border-top: 1px solid var(--line); padding-top: var(--space-lg) }
@media (max-width: 760px) { .sf-main { grid-template-columns: minmax(0, 1fr) } .sf-walk { height: 180px } }
`
