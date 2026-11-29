// Wikshi lens renderer. One fixed skeleton (8 text boxes + 2 images) is
// created once; every screen after that is text/brightness updates and small
// sprite swaps, so nothing flickers on hardware.
import { TextContainerProperty, ImageContainerProperty, MenuContainerProperty, MenuItemProperty } from '@evenrealities/even_hub_sdk'
import { getTextWidth, measureTextWrap } from '@evenrealities/pretext'
import { bar, missingGlyphs } from '@maticsh/glasses'
import type { AvatarState, Card, HomeView } from '@wikshi/shared'
import { showPage, setText, setImage, store, W, H } from './bridge.ts'
import { tick, blank } from './sprites.ts'
import { frame, hasAvatar, avatarIds, avatarName } from './oba.ts'
import { DEFAULT_AVATAR } from '@wikshi/shared'

export const INK = { primary: 4, body: 3, secondary: 2, meta: 1, off: 0 }

// the wearer's settings (pushed by the server; these are the defaults)
import type { LensPrefs } from '@wikshi/shared'
export const prefs: LensPrefs = { animation: 'lively', transitions: true, pageSeconds: 6, textSize: 'normal', handsFree: false, voiceOut: true }
export function setPrefs(p: LensPrefs) { Object.assign(prefs, p) }
const bodyLines = () => (prefs.textSize === 'large' ? 3 : 4)
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// ---- skeleton -------------------------------------------------------------
const FRAME = { x: 6, y: 32, w: 570, cols: 26, rows: 6 } // 20px box glyphs × 28
const row = (k: number) => FRAME.y + 27 * k
const T = {
  cap: { id: 1, name: 'cap', x: 0, y: 0, w: W, h: H },
  status: { id: 2, name: 'status', x: 12, y: 2, w: 320, h: 27 },
  meta: { id: 3, name: 'meta', x: 336, y: 2, w: 196, h: 27 }, // fits "14 waiting" and "12 done · 14 left"
  frame: { id: 4, name: 'frame', x: FRAME.x, y: FRAME.y, w: FRAME.w, h: 27 * (FRAME.rows + 2) },
  title: { id: 5, name: 'title', x: 12, y: row(0) + 8, w: 552, h: 27 },
  body: { id: 6, name: 'body', x: 12, y: row(1) + 22, w: 540, h: 27 * 4 },
  bar: { id: 7, name: 'bar', x: 12, y: row(5) + 30, w: 552, h: 27 }, // below a full 4-line draft
  hint: { id: 8, name: 'hint', x: 12, y: 258, w: 552, h: 27 },
} as const
type Slot = keyof typeof T
const AV = { id: 9, name: 'wiki', x: 540, y: 0, s: 32 }
const AC = { id: 10, name: 'accent', x: 500, y: row(2) + 4, s: 48 }

let hintSaved = { text: ' ', ink: 1 }
let titleSaved = { text: ' ', ink: 1 }
let metaSaved = { text: ' ', ink: 1 }
let toasting = false // a short note owns the top-right corner; what belongs there comes back after
let overlay = false // true while voice owns the hint line
let voiceTitle = false // true while a voice note owns the title line
let checkGlyphs = (_: string) => {}
const HOME_SLOTS = new Set<Slot>(['status', 'meta', 'hint'])
const put = async (s: Slot, content: string, ink?: number): Promise<boolean> => {
  if (layout === 'home' && !HOME_SLOTS.has(s)) await ensureMain()
  checkGlyphs(content)
  if (s === 'hint') { hintSaved = { text: content, ink: ink ?? hintSaved.ink }; if (overlay) return Promise.resolve(true) }
  if (s === 'meta') { metaSaved = { text: content, ink: ink ?? metaSaved.ink }; if (toasting) return Promise.resolve(true) }
  if (s === 'title') { titleSaved = { text: content, ink: ink ?? titleSaved.ink }; if (voiceTitle) return Promise.resolve(true) }
  return setText(T[s].id, T[s].name, content, ink)
}
const putRaw = (s: Slot, content: string, ink?: number) => (checkGlyphs(content), setText(T[s].id, T[s].name, content, ink))
// glyphs the firmware font lacks vanish with no error: catch them in dev
if (import.meta.env.DEV) {
  const seen = new Set<string>()
  checkGlyphs = (text: string) => { for (const g of missingGlyphs(text)) if (!seen.has(g)) { seen.add(g); console.warn('glyph missing on G2:', g) } }
}

function frameText() {
  // Rounded top/bottom rules only: '│' doesn't fill a 27px line and reads as dashes.
  return ['╭' + '─'.repeat(FRAME.cols) + '╮', ...Array(FRAME.rows).fill(' '), '╰' + '─'.repeat(FRAME.cols) + '╯'].join('\n')
}
// Fewer lit pixels on an additive display: no box around content. The frame
// container stays (for layout stability) but draws nothing.
void frameText
const FRAME_TEXT = ' '

/** The bottom line: each gesture and the one word it does ("tap send   |   swipe 2/6   |   hold edit"). */
const actionBar = (tap: string, browse?: string, hold?: string) =>
  [`tap ${tap}`, browse && `swipe ${browse}`, hold && (hold.startsWith('hold') ? hold : `hold ${hold}`)].filter(Boolean).join('   |   ')
const unquote = (s: string) => s.replace(/^["“'\s]+|["”'\s]+$/g, '')

/** Pad with 5px spaces so text ends at the right edge of a box. */
const rightAlign = (text: string, w: number) => ' '.repeat(Math.max(0, Math.floor((w - getTextWidth(text) - 4) / 5))) + text

/** Fit text into maxLines at width (pixel-accurate), ending with '…' if cut. */
/** Text cut to fit a box, wrapped here at spaces: the lens's own wrap breaks "18:00" at the colon. */
export function fit(text: string, width: number, maxLines: number) {
  const clean = text.replace(/\n{2,}/g, '\n').trim()
  if (!clean) return ' ' // an empty string leaves the old text on the lens
  const lines = (t: string) => hardWrap(t, width).split('\n').length
  if (lines(clean) <= maxLines) return hardWrap(clean, width)
  let lo = 0, hi = clean.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lines(clean.slice(0, mid).trimEnd() + '…') <= maxLines) lo = mid
    else hi = mid - 1
  }
  const cut = clean.lastIndexOf(' ', lo) > lo * 0.6 ? clean.lastIndexOf(' ', lo) : lo
  return hardWrap(clean.slice(0, cut).trimEnd() + '…', width)
}

// ---- lifecycle --------------------------------------------------------------
let gen = 0 // bumps on every screen change; running animations check it
const live = (g: number) => g === gen
const ST = { id: 11, name: 'stage', x: (W - 144) / 2, y: (H - 144) / 2, s: 144 } // centre stage for transitions

// Two page layouts. "main": the text slots every screen draws in. "home": a native list for the tabs,
// so the glasses draw a box around the one the cursor is on and move it as you swipe (Even's own
// selection pattern); text slots for the greeting, the next meeting and the hint. Rebuilt only on change.
let layout: 'main' | 'home' = 'main'
const textBox = (s: Slot, cap = 0, content = ' ', ink: number = INK.body) => new TextContainerProperty({
  xPosition: T[s].x, yPosition: T[s].y, width: T[s].w, height: T[s].h,
  borderWidth: 0, borderColor: 0, paddingLength: 0,
  containerID: T[s].id, containerName: T[s].name, content, textColor: ink, isEventCapture: cap,
  zOrderIndex: 10 + T[s].id,
})
const imgBox = (c: { id: number; name: string; x: number; y: number; s: number }) =>
  new ImageContainerProperty({ xPosition: c.x, yPosition: c.y, width: c.s, height: c.s, containerID: c.id, containerName: c.name, zOrderIndex: c.id - 8 })
const menu = () => new MenuContainerProperty({ menuItems: MENU.map(m => new MenuItemProperty({ itemID: m.id, itemName: m.name })) })
// Home's wheel: the selected kind sits in a bordered box with its whole summary; the rest are listed
// below by name. A swipe turns the wheel (the next one moves into the box). The box is a real container
// border, Even's own selection highlight, so nothing is redrawn but text.
// Home's next meeting, top right: wider than the card screens' meta line (same container id)
const HERO = { id: 3, name: 'meta', x: 290, y: 2, w: 244, h: 27 }
const SEL = { id: 13, name: 'sel', x: 6, y: 40, w: 564, h: 104 } // the selected kind: name + 2 summary lines, inside the border
// the other kinds, listed plainly below the box in the order a swipe brings them
const REST = { id: 14, name: 'rest', x: 18, y: 154, w: 540, h: 96 }
async function buildMain() {
  // Stacking: images at the back, text in front, so an image container (even a
  // blank one) can never hide text. zOrderIndex is all-or-nothing per page.
  await showPage({
    textObject: [textBox('cap', 1), textBox('status'), textBox('meta'), textBox('frame'), textBox('title'), textBox('body'), textBox('bar'), textBox('hint')],
    imageObject: [imgBox(AV), imgBox(AC), imgBox(ST)],
    // the glasses' Menu button: one fixed list, each item acting on whatever is on the lens
    menuObject: menu(),
  })
  layout = 'main'
}
/** Back to the main layout before a screen that draws in its text slots. */
async function ensureMain() {
  if (layout === 'main') return
  await buildMain()
  await setImage(AC.id, AC.name, await blank(AC.s))
  await setImage(ST.id, ST.name, await blank(ST.s))
  await avatar(avatarState)
}
async function buildHome(status: string, title: string, hint: string, titleInk: number) {
  const panel = (c: typeof SEL, border: number, ink: number, content = ' ') => new TextContainerProperty({
    xPosition: c.x, yPosition: c.y, width: c.w, height: c.h, borderWidth: border, borderColor: border ? 13 : 0, borderRadius: border ? 10 : 0, paddingLength: border ? 8 : 0,
    containerID: c.id, containerName: c.name, content, textColor: ink, isEventCapture: 0, zOrderIndex: 10 + c.id,
  })
  await showPage({
    textObject: [textBox('cap', 1), textBox('status', 0, status, INK.secondary), panel(HERO, 0, titleInk, title),
      panel(SEL, 2, INK.primary), panel(REST, 0, INK.secondary), textBox('hint', 0, hint, INK.meta)],
    imageObject: [imgBox(AV), imgBox(AC), imgBox(ST)],
    menuObject: menu(),
  })
  layout = 'home'
  await setImage(AC.id, AC.name, await blank(AC.s))
  await setImage(ST.id, ST.name, await blank(ST.s))
  await avatar(avatarState)
}

export async function mount() {
  await buildMain()
  avatarId = (await store.get('wk.avatar')) || DEFAULT_AVATAR
  for (let f = 0; f < 4; f++) await tick(AC.s, f)
  await setImage(AC.id, AC.name, await blank(AC.s))
  await setImage(ST.id, ST.name, await blank(ST.s))
  await put('status', 'wikshi', INK.secondary)
  await avatar('idle')
  startAnimator()
}

/** The Menu button's items (firmware: at most 10, names up to 32 bytes). main.ts runs them. */
export const MENU = [
  { id: 1, name: 'Go home', act: 'home' },
  { id: 2, name: 'Talk to Wikshi', act: 'talk' },
  { id: 6, name: 'Read the email', act: 'original' },
  { id: 3, name: 'Undo last action', act: 'say:Undo that' },
  { id: 4, name: 'What can I say here?', act: 'say:What can I say here?' },
  { id: 5, name: 'Sign out', act: 'unpair' },
] as const

// ---- avatar (open-bot-avatar, rendered for the lens) --------------------------
let avatarId = DEFAULT_AVATAR
let avatarState: AvatarState = 'idle'
let stateSince = Date.now()
let onStage = false // true while the avatar lives in the bigger 48px spot on Home
let inTransition = false

export async function setAvatarId(id: string) {
  if (!hasAvatar(id)) return
  avatarId = id
  await store.set('wk.avatar', id)
  await paintAvatar()
}

export async function avatar(state: AvatarState) {
  if (state !== avatarState) { avatarState = state; stateSince = Date.now() }
  await paintAvatar()
}

async function paintAvatar() {
  if (inTransition) return
  const now = Date.now()
  const c = onStage ? AC : AV
  const png = await frame({ id: avatarId, canvasSize: c.s, state: avatarState, time: now / 1000, stateAge: (now - stateSince) / 1000 })
  await setImage(c.id, c.name, png)
}

async function toStage(on: boolean) {
  if (on === onStage) return
  onStage = on
  if (on) await setImage(AV.id, AV.name, await blank(AV.s))
  else await setImage(AC.id, AC.name, await blank(AC.s))
  await paintAvatar()
}

/**
 * One clock for the avatar. open-bot-avatar owns the motion (blinks, wander,
 * thinking dots, done spin, happy hop); we only advance time. On Home (nothing
 * to read) ~3 fps; on cards it updates slowly so nothing pulls your eye while
 * you read, except states that are themselves the message (thinking, done).
 */
function startAnimator() {
  void (async () => {
    for (;;) {
      const busy = avatarState === 'think' || avatarState === 'done' || avatarState === 'listen' || avatarState === 'alert'
      const calm = prefs.animation === 'calm' ? 3 : 1
      await sleep(screen === 'onboard' ? 300 : (screen === 'home' ? 400 : busy ? 250 : 1500) * calm) // Home has nothing to read: a little more life
      if (prefs.animation === 'off' && screen !== 'onboard' && !busy) continue // still: only state changes (thinking, done) move
      try { if (screen === 'onboard') await paintPick(); else await paintAvatar() } catch { /* a dropped frame is fine */ }
    }
  })()
}

/**
 * Avatar transition between screens: the text clears, your avatar pops into the
 * centre stage, looks at you, and hands over to the next screen (~0.7 s).
 */
export async function transition(mood: 'in' | 'out' = 'in') {
  if (!prefs.transitions) { ++gen; return }
  ++gen
  inTransition = true
  try {
    for (const s of ['frame', 'title', 'body', 'bar', 'hint', 'meta'] as const) await put(s, ' ')
    await setImage(AV.id, AV.name, await blank(AV.s))
    await setImage(AC.id, AC.name, await blank(AC.s))
    const sizes = mood === 'in' ? [36, 76, 112, 124, 112, 64] : [64, 112, 124, 96, 52, 28]
    const t0 = Date.now()
    for (const [i, size] of sizes.entries()) {
      const png = await frame({ id: avatarId, canvasSize: ST.s, drawSize: size, state: i >= 2 && i <= 3 ? 'happy' : 'idle', time: (t0 + i * 90) / 1000, gaze: { x: 0, y: 0.2 } })
      await setImage(ST.id, ST.name, png)
      await sleep(70)
    }
    await setImage(ST.id, ST.name, await blank(ST.s))
  } finally {
    inTransition = false
  }
}

// ---- screens ----------------------------------------------------------------
export type Screen = 'boot' | 'pair' | 'home' | 'card' | 'undo' | 'result' | 'answer' | 'onboard' | 'tour' | 'voice' | 'original'
export let screen: Screen = 'boot'
/** A (re)connect means the server will re-send the current view. */
export function resetScreen() { ++gen; screen = 'boot'; currentCardId = null }

async function clearCardArea() {
  if (!onStage) await setImage(AC.id, AC.name, await blank(AC.s))
  for (const s of ['frame', 'title', 'body', 'bar'] as const) await put(s, ' ')
}

export async function showPair(code: string, url: string) {
  const g = ++gen
  await toStage(false)
  screen = 'pair'
  await ensureMain()
  await clearCardArea()
  await put('status', 'wikshi', INK.secondary)
  await put('meta', ' ')
  await put('frame', FRAME_TEXT, INK.secondary)
  await put('title', 'Your mail, meetings and docs, ready on your lens.', INK.secondary)
  const host = url.replace(/^https?:\/\//, '')
  await put('body', `${host}\n\n${code.slice(0, 3)} ${code.slice(3)}`, INK.primary)
  await put('bar', fit('On your phone, open the link, enter the code, sign in.', T.bar.w, 1), INK.meta)
  await put('hint', 'swipe guest demo   |   double-tap exit', INK.meta)
  if (live(g)) await avatar('idle')
}

export let homeSelection = 0
let lastHome: HomeView | null = null
export async function showHome(view: HomeView) {
  const g = ++gen
  const fresh = screen !== 'home'
  screen = 'home'
  lastHome = view
  homeSelection = Math.min(homeSelection, Math.max(0, view.suggestions.length - 1))
  const title = view.clear ? 'all clear' : view.hero ? fit(view.hero.big ? `${view.hero.big}   ${view.hero.label}` : view.hero.label, 440, 1) : view.waiting ? ' ' : 'nothing needs you'
  const titleInk = view.clear || view.hero ? INK.primary : INK.secondary
  if (view.suggestions.length) {
    const hint = homeHint()
    // the one thing worth a glance up top: the next meeting
    const next = nextLine(view)
    if (layout !== 'home') await buildHome(next, ' ', hint, INK.secondary)
    else { await put('status', next, INK.secondary); await put('meta', ' '); await put('hint', hint, INK.meta) }
    await renderWheel(g, fresh)
    if (live(g) && avatarState !== 'happy') await avatar(view.waiting ? 'needs' : 'idle')
    return
  }
  // nothing waiting: the calm screen, in the text layout, with a few words worth reading
  await ensureMain()
  if (fresh) await clearCardArea()
  await put('status', nextLine(view), INK.secondary)
  await put('meta', ' ', INK.meta)
  await put('title', view.setup ? view.setup.title : view.clear ? clearHeadline() : title, view.setup ? INK.primary : titleInk)
  await renderSuggestions()
  await put('hint', 'hold talk', INK.meta)
  if (live(g) && avatarState !== 'happy') await avatar(view.waiting ? 'needs' : 'idle')
}
/** Text cut to whole sentences that fit (never half a thought); a single long sentence ends with "…". */
function wholeSentences(text: string, width: number, lines: number) {
  const t = text.replace(/\s*\n\s*/g, ' ').trim()
  if (hardWrap(t, width).split('\n').length <= lines) return t
  const parts = t.match(/[^.!?]+[.!?]+(\s|$)/g) ?? [t]
  let out = ''
  for (const p of parts) { const next = `${out} ${p.trim()}`.trim(); if (hardWrap(next, width).split('\n').length > lines) break; out = next }
  return out || fit(t, width, lines)
}
let wheelSeq = 0
/** "FYI 11" reads as "FYI11" on the lens: a hyphen between a kind's name and its count. */
const labelOf = (l: string) => l.replace(/^(.*?\S)\s+(\d+)$/, '$1 - $2')
/** The box: the selected kind's name, then its summary typed in a few words at a time; below it, the others. */
async function renderWheel(g = gen, reveal = true) {
  if (!lastHome || layout !== 'home') return
  const tabs = lastHome.suggestions
  const n = tabs.length
  const sel = tabs[homeSelection]!
  const head = labelOf(sel.label)
  const summary = hardWrap(wholeSentences(sel.summary ?? '', SEL.w - 30, 2), SEL.w - 30)
  const others = Array.from({ length: n - 1 }, (_, k) => labelOf(tabs[(homeSelection + 1 + k) % n]!.label))
  await setText(REST.id, REST.name, others.length ? others.join('\n') : ' ', INK.secondary)
  const seq = ++wheelSeq
  if (!reveal || !summary) return void setText(SEL.id, SEL.name, `${head}\n${summary}`, INK.primary)
  const words = summary.split(' ')
  const steps = 4
  for (let k = 1; k <= steps; k++) {
    if (seq !== wheelSeq || !live(g)) return
    await setText(SEL.id, SEL.name, `${head}\n${words.slice(0, Math.ceil((words.length * k) / steps)).join(' ')}`, INK.primary)
    if (k < steps) await sleep(90)
  }
}
/** "meeting at 18:00 · Launch review" / "meeting in 12 min · Launch review", or nothing. */
function nextLine(view: HomeView) {
  const h = view.hero
  if (!h) return ' '
  const when = !h.big ? '' : /min$/.test(h.big) ? `in ${h.big}` : `at ${h.big}`
  return fit(`meeting${when ? ` ${when}` : ''} · ${h.label}`, T.status.w, 1)
}
/** All clear, said like a person would at that hour. */
function clearHeadline() {
  const h = new Date().getHours()
  return h < 11 ? 'All clear. A quiet start to the day.' : h < 17 ? 'All clear. Nothing needs you right now.' : h < 21 ? 'All clear. The rest of the day is yours.' : 'All clear. You can switch off.'
}
async function renderSuggestions() {
  if (!lastHome || layout === 'home') return
  // the next meeting is on the top line; here, what happens now and what you can do meanwhile
  const lines = lastHome.setup ? [lastHome.setup.body]
    : lastHome.clear ? [lastHome.note, "I'll let you know when something needs you.", 'Or hold the touchpad: "what\'s on tomorrow?"']
    : [lastHome.note, lastHome.hero?.sub]
  await put('body', fit(lines.filter(Boolean).join('\n') || ' ', T.body.w - 70, 3), INK.body)
  await put('bar', ' ')
}
/** Swiping on Home moves to the next kind: name it ("swipe FYI"), so the word says where it goes. */
function homeHint() {
  const tabs = lastHome?.suggestions ?? []
  const next = tabs.length > 1 ? tabs[(homeSelection + 1) % tabs.length]!.label.replace(/\s+\d+$/, '') : undefined
  return actionBar('open', next, 'talk')
}
/** The row the native list's box was on when it was tapped (the glasses move the box themselves). */
export function setHomeSelection(i: number) {
  if (lastHome?.suggestions.length) homeSelection = Math.max(0, Math.min(i, lastHome.suggestions.length - 1))
}
export async function moveHomeSelection(delta: number) {
  if (!lastHome?.suggestions.length) return null
  homeSelection = (homeSelection + delta + lastHome.suggestions.length) % lastHome.suggestions.length
  if (layout === 'home') await put('hint', homeHint(), INK.meta)
  await renderWheel()
  return lastHome.suggestions[homeSelection]!.id
}
export const selectedSuggestion = () => lastHome?.suggestions[homeSelection]?.id ?? 'queue'

// Privacy view (C23): in public, a card first shows only its neutral line
// ("Maya is waiting · reply"); a tap opens it. Expanding is local, instant.
let collapsed: { card: Card; pos: { index: number; total: number } } | null = null
export const isCollapsed = () => collapsed !== null && screen === 'card'
export async function expand() {
  if (!collapsed) return
  const { card, pos } = collapsed
  collapsed = null
  await showCard({ ...card, privacy: false }, pos)
}

/** "7 waiting", or mid-run "3 done · 4 left". */
function cardMeta(pos: { total: number }, run?: { done: number; since: number }) {
  if (!run || run.done === 0) return `${pos.total} waiting`
  return `${run.done} done · ${pos.total} left`
}

export async function showCard(card: Card, pos: { index: number; total: number }, run?: { done: number; since: number }) {
  if (card.privacy && !(screen === 'card' && currentCardId === card.id && !collapsed)) {
    const g = ++gen
    await toStage(false)
    screen = 'card'
    await ensureMain()
    currentCardId = card.id
    collapsed = { card, pos }
    await setImage(AC.id, AC.name, await blank(AC.s))
    await put('status', 'wikshi', INK.secondary)
    await put('meta', rightAlign(cardMeta(pos, run), T.meta.w), INK.meta)
    await put('frame', FRAME_TEXT, INK.primary)
    await put('title', fit(card.privacyLine, T.title.w, 1), INK.primary)
    await put('body', ' ')
    await put('bar', ' ')
    await put('hint', actionBar('show', undefined, 'talk'), INK.meta)
    if (live(g)) await avatar('needs')
    return
  }
  collapsed = null
  const g = ++gen
  await toStage(false)
  const sameCard = screen === 'card' && currentCardId === card.id
  if (!sameCard) {
    cardShownAt = Date.now()
    // a spoken answer's footer belongs to the previous screen
    if (overlay && answerMode === 'toast') { clearTimeout(answerTimer); overlay = false }
  }
  currentOption = card.option?.index
  screen = 'card'
  await ensureMain()
  currentCardId = card.id
  if (!sameCard) await setImage(AC.id, AC.name, await blank(AC.s))
  // what kind of card this is comes first, so you always know what you're looking at
  const k = card.kindLabel ?? ''
  const said = !k || card.title.toLowerCase().startsWith(k) || (k === 'several apps' && /^\d+ apps?\b/i.test(card.title))
  // who and what; how long ago isn't worth the space
  const title = card.title.replace(/\s·\s(just now|\d+ min ago|\d+[hd] ago)$/, '')
  await put('status', fit(said ? title : `${k} · ${title}`, T.status.w, 1), INK.secondary)
  await put('meta', rightAlign(cardMeta(pos, run), T.meta.w), INK.meta)
  await put('frame', FRAME_TEXT, INK.primary)
  // the ask, dim and unquoted; the prepared answer below it is the bright thing
  const askLine = fit(unquote(card.quote ?? card.privacyLine), T.title.w, 1)
  if (card.edited) {
    // what your voice just changed, right where you're looking; the ask comes back after a moment.
    // While your words still hold the title line, it waits for them to leave
    editedNote = { cardId: card.id, text: fit(`edited: ${card.edited}`, T.title.w, 1), ask: askLine }
    await put('title', askLine, INK.secondary)
    if (!voiceTitle) await flashEdited()
  } else await put('title', askLine, INK.secondary)
  // the version showing, by name, and where it sits among them ("suggested · 1 of 6")
  const browse = card.option && card.option.count > 1 ? `${/^(reply|nudge|owe|comment)$/.test(card.type) || /^send\b/.test(card.primary.label) ? 'draft' : card.type === 'brief' ? 'part' : 'option'} ${card.option.index}/${card.option.count}` : ''
  // a card always says something: the draft, else the ask, else its one-line summary.
  // Lists (a job across apps, an FYI bundle, a brief) keep one item per line; the rest reads as running text
  const text = card.draft || card.quote || card.privacyLine || ' '
  const list = card.type === 'cross_app' || card.type === 'fyi' || card.type === 'brief' || card.type === 'followup_pack'
  const pages = paginate(list ? text : text.replace(/\n+/g, ' '), T.body.w, bodyLines())
  const draft = pages[0]!
  // the bar: exactly who it goes to, and what the draft commits you to (checked against your calendar)
  const readback = [(card.readback ?? '').replace(/^to /, '→ '), card.claims ?? ''].filter(Boolean).join(' · ')
  // read before you act: a draft longer than the lens pages by tap, and its action appears on the last page
  lastCard = { card, pos, run }
  const label = card.option && card.option.count > 1 ? card.option.label : ''
  cardPaging = { pages, i: 0, primary: card.primary.label, browse, readback, label, first: (card.option?.index ?? 1) <= 1, voice: (card.voiceHint ?? (card.voiceEditable ? 'hold edit' : '')).replace(/^hold to /, 'hold ') }
  await renderCardPage(0)
  if (sameCard) { await put('body', draft, INK.primary); return }
  // AI draft types itself in (only the first time a card appears)
  // quick type-in (about half a second for any draft): it signals "freshly written", it shouldn't make anyone wait
  const step = Math.max(6, Math.ceil(draft.length / 10))
  for (let i = 0; live(g); i = Math.min(i + step, draft.length)) {
    const done = i >= draft.length
    await put('body', draft.slice(0, i) + (done ? '' : '▌'), INK.primary)
    if (done) break
    await sleep(45)
  }
  if (live(g) && !sameCard) await avatar('needs')
}

let cardPaging: { pages: string[]; i: number; primary: string; browse: string; readback: string; label: string; first: boolean; voice: string } | null = null
let lastCard: { card: Card; pos: { index: number; total: number }; run?: { done: number; since: number } } | null = null
/** Back from the original email to the card it belongs to, as it was (no retyping). */
export async function backToCard() {
  if (!lastCard) return
  screen = 'card'
  await showCard(lastCard.card, lastCard.pos, lastCard.run)
}
/** The card's action line: tap, the versions, and (when the draft can be changed by voice) how to change it. */
function cardBar(tap: string, browse: string, voice: string) {
  // the card's own action words ("send", "save draft", "screen out") are already short; no "tap to"
  const bar = actionBar(tap.replace(/^tap (to )?/, ''), browse || undefined, voice || undefined)
  // not now: the card waits on Home. Said whenever it fits, so the easy tap is never the only way out
  const out = `${bar}   |   double-tap later`
  return getTextWidth(out) < T.hint.w - 16 ? out : bar
}
async function renderCardPage(i: number, body = false) {
  if (!cardPaging) return
  const { pages, primary, browse, readback, label, first, voice } = cardPaging
  cardPaging.i = i
  const last = i >= pages.length - 1
  if (body) await put('body', pages[i]!, INK.primary)
  // who it goes to, which version this is, and (on the first version) that swiping up shows the email itself
  const parts = [readback, label, pages.length > 1 ? `${i + 1}/${pages.length}` : ''].filter(Boolean)
  const withOriginal = [...parts, '↑ original'].join('   ·   ')
  const bar = first && getTextWidth(withOriginal) < T.bar.w - 12 ? withOriginal : parts.join('   ·   ')
  await put('bar', fit(bar || ' ', T.bar.w, 1), INK.meta)
  await put('hint', fit(cardBar(last ? primary : 'more', browse, voice), T.hint.w, 1), INK.meta)
}
/** A tap on a card that still has unread pages turns the page instead of acting. */
export async function nextCardPage() {
  if (screen !== 'card' || !cardPaging || cardPaging.i >= cardPaging.pages.length - 1) return false
  await renderCardPage(cardPaging.i + 1, true)
  return true
}

/** Splits text into lens pages of maxLines at width; every page but the last ends with "…". */
/** Breaks lines only at spaces (the glasses would also break at "." and split "$3.05M"). Each line fits
 *  the width by our own measure, so the firmware never has to wrap inside a word. */
export function hardWrap(text: string, width: number) {
  return text.split('\n').map(para => {
    const lines: string[] = []
    let line = ''
    // words and the spaces between them, so a bar spaced with runs of spaces keeps its gaps
    for (const tok of para.match(/ +|[^ ]+/g) ?? []) {
      if (tok.startsWith(' ')) { line += tok; continue }
      const next = line + tok
      if (line.trim() && getTextWidth(next) > width - 16) { lines.push(line.trimEnd()); line = tok } else line = next
    }
    if (line.trim()) lines.push(line.trimEnd())
    return lines.join('\n')
  }).join('\n')
}

export function paginate(text: string, width: number, maxLines: number): string[] {
  const out: string[] = []
  let rest = text.replace(/\n{2,}/g, '\n').trim()
  while (rest) {
    if (measureTextWrap(rest, width - 12).lineCount <= maxLines) { out.push(rest); break }
    let lo = 0, hi = rest.length
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (measureTextWrap(rest.slice(0, mid).trimEnd() + ' …', width - 12).lineCount <= maxLines) lo = mid
      else hi = mid - 1
    }
    // break at a word boundary
    const cut = rest.lastIndexOf(' ', lo) > lo * 0.6 ? rest.lastIndexOf(' ', lo) : lo
    out.push(rest.slice(0, cut).trimEnd() + ' …')
    rest = rest.slice(cut).trimStart()
    if (out.length > 8) break
  }
  return out.length ? out.map(p => hardWrap(p, width)) : [' ']
}
export let currentCardId: string | null = null
export let currentOption: number | undefined
/** A private card showing only its neutral line: nothing of it is opened until a tap shows it. */
export const cardCollapsed = () => collapsed !== null
let cardShownAt = 0
/** True for ~0.9 s after a new card appears: a tap then was meant for the previous screen. */
export const cardJustArrived = () => screen === 'card' && Date.now() - cardShownAt < 900

export async function showUndo(label: string, ms: number) {
  const g = ++gen
  screen = 'undo'
  await ensureMain()
  // a clean slate: nothing left over from the conversation that started it
  await put('title', ' ')
  if (!currentCardId) await put('status', ' ')
  await put('body', label, INK.body)
  await put('hint', actionBar('undo', undefined, 'change'), INK.meta)
  await avatar('think')
  const N = 26
  const t0 = Date.now()
  // countdown runs in the background so an undo tap is handled immediately
  void (async () => {
    for (let i = 0; live(g); i++) {
      const left = Math.max(0, ms - (Date.now() - t0))
      const filled = Math.round((left / ms) * N)
      await put('bar', '━'.repeat(filled) + '─'.repeat(N - filled), INK.secondary)
      if (left <= 0) break
      await sleep(Math.max(120, ms / N))
    }
  })()
}

export async function showResult(ok: boolean, text: string) {
  const g = ++gen
  screen = 'result'
  await ensureMain()
  await put('bar', ' ')
  await put('hint', ok ? 'hold undo or ask' : 'hold retry', INK.meta)
  if (ok) for (let f = 0; f < 4 && live(g); f++) { await setImage(AC.id, AC.name, await tick(AC.s, f)); await sleep(70) }
  await put('body', text, ok ? INK.body : INK.primary)
  await avatar(ok ? 'done' : 'alert')
  // focus ring settles
  for (const b of [INK.body, INK.secondary]) { if (!live(g)) return; await put('frame', FRAME_TEXT, b); await sleep(120) }
}

export async function clearCard() {
  ++gen
  currentCardId = null
  screen = 'boot' // the next 'home' message may render
  for (const b of [INK.secondary, INK.meta, INK.off]) { await put('frame', FRAME_TEXT, b); await sleep(50) }
  await clearCardArea()
}

let toastTimer: ReturnType<typeof setTimeout> | undefined
export async function showToast(text: string) {
  clearTimeout(toastTimer)
  toasting = true
  await putRaw('meta', rightAlign(text, T.meta.w), INK.body)
  toastTimer = setTimeout(() => { toasting = false; void putRaw('meta', metaSaved.text, metaSaved.ink) }, 1800)
}

export async function showAnswer(question: string, answer: string, detail?: string, source?: string) {
  ++gen
  await toStage(false)
  screen = 'answer'
  await ensureMain()
  await clearCardArea()
  await put('status', fit(question, T.status.w, 1), INK.meta)
  await put('title', fit('→ ' + answer, T.title.w, 1), INK.primary)
  await put('body', fit(detail ?? '', T.body.w, 3), INK.body)
  await put('bar', source ? fit(source, T.bar.w, 1) : ' ', INK.meta)
  await put('hint', actionBar('home', undefined, 'ask'), INK.meta)
  await avatar('idle')
}

// ---- the original email behind a card: plain text, a page at a time -----------------
let original: { pages: string[]; i: number; more: number } | null = null
export async function showOriginal(o: { from: string; when: string; subject: string; text: string; more: number }) {
  ++gen
  screen = 'original'
  await ensureMain()
  await setImage(AC.id, AC.name, await blank(AC.s))
  original = { pages: paginate(o.text, T.body.w, bodyLines()), i: 0, more: o.more }
  await put('status', fit(`${o.from}${o.when ? ` · ${o.when}` : ''}`, T.status.w, 1), INK.secondary)
  await put('meta', rightAlign('original', T.meta.w), INK.meta)
  await put('frame', FRAME_TEXT, INK.secondary)
  await put('title', fit(o.subject || ' ', T.title.w, 1), INK.secondary)
  await renderOriginal()
  await avatar('idle')
}
async function renderOriginal() {
  if (!original) return
  const { pages, i, more } = original
  await put('body', pages[i]!, INK.body)
  const where = [pages.length > 1 ? `page ${i + 1} of ${pages.length}` : '', more ? `${more} earlier in the thread` : ''].filter(Boolean).join('   ·   ')
  await put('bar', where || ' ', INK.meta)
  await put('hint', actionBar('back to card', pages.length > 1 ? (i < pages.length - 1 ? 'more' : 'back up') : undefined), INK.meta)
}
/** ↕ on the original turns pages; returns false when there is nowhere to go (swipe up on page 1). */
export async function pageOriginal(delta: number) {
  if (!original) return false
  const i = original.i + delta
  if (i < 0 || i >= original.pages.length) return false
  original.i = i
  await renderOriginal()
  return true
}

export async function showTrace(lines: string[]) {
  await put('body', fit(lines.join('\n'), T.body.w, 4), INK.body)
}

export async function setOnline(online: boolean) {
  await put('meta', online ? ' ' : rightAlign('reconnecting…', T.meta.w), INK.meta)
}

// ---- first startup: pick a companion, then a 3-card tour -----------------------
const PICK = () => { const ids = avatarIds(); return [DEFAULT_AVATAR, ...ids.filter(i => i !== DEFAULT_AVATAR)] }
let pickIndex = 0
let pickSince = Date.now()

async function paintPick() {
  const id = PICK()[pickIndex]!
  const now = Date.now()
  // a little hello for the first second on each avatar, then idle life
  const state = now - pickSince < 1100 ? 'happy' : 'idle'
  const png = await frame({ id, canvasSize: ST.s, drawSize: 124, state, time: now / 1000 })
  if (screen !== 'onboard') return // the picker closed while this frame rendered
  await setImage(ST.id, ST.name, png)
}

export async function showPicker() {
  ++gen
  screen = 'onboard'
  await ensureMain()
  await toStage(false)
  for (const s of ['frame', 'title', 'body', 'bar'] as const) await put(s, ' ')
  await setImage(AV.id, AV.name, await blank(AV.s))
  await put('status', 'pick your companion', INK.secondary)
  await renderPickLabels()
  await paintPick()
}
async function renderPickLabels() {
  const ids = PICK()
  const id = ids[pickIndex]!
  await put('meta', rightAlign(`${pickIndex + 1} / ${ids.length}`, T.meta.w), INK.meta)
  await put('hint', `${actionBar('choose', avatarName(id))}`, INK.body)
}
export async function movePick(delta: number) {
  const n = PICK().length
  pickIndex = (pickIndex + delta + n) % n
  pickSince = Date.now()
  await renderPickLabels()
  await paintPick()
}
/** Locks in the current pick; returns its id. */
export async function choosePick() {
  const id = PICK()[pickIndex]!
  await setAvatarId(id)
  return id
}

const TOUR = (name: string) => [
  { title: `hi, I'm ${name}`, body: 'I work through your mail, calendar, docs and notes all day, and bring you only what needs you.' },
  { title: 'one tap does it', body: 'the bottom line says what each one does:\ntap send   |   swipe draft 2/3   |   hold edit\nnothing sends until you tap, and you can undo\nswipe up: the email   ·   double-tap: later' },
  { title: 'or just talk', body: `hold anywhere and say it.\n"what's next" · "reply yes" · "move it to Friday"` },
]
let tourStep = 0
export async function showTour(step = 0) {
  ++gen
  screen = 'tour'
  await ensureMain()
  tourStep = step
  const t = TOUR(avatarName(avatarId))[step]!
  await setImage(ST.id, ST.name, await blank(ST.s))
  await put('status', `getting started · ${step + 1} of 4`, INK.secondary)
  practice = null
  await put('meta', ' ')
  await put('frame', FRAME_TEXT, INK.secondary)
  await put('title', t.title, INK.primary)
  await put('body', fit(t.body, T.body.w, 4), INK.body)
  await put('bar', ' ')
  await put('hint', actionBar(step < 2 ? 'next' : 'try one'), INK.meta)
  await avatar(step === 0 ? 'happy' : 'idle')
}
/** Advances the tour; returns true when it's finished. The last step is a practice card. */
export async function nextTour() {
  if (tourStep >= 2) { await showPractice(0); return false }
  await showTour(tourStep + 1)
  return false
}

// A practice card (Superhuman's onboarding idea: a pretend inbox you can clear safely). It looks and
// works like a real reply card, made up and local: tap, swipe and hold all do what they will do on
// real mail, and nothing leaves the glasses.
const PRACTICE = [
  { label: 'suggested', text: 'Hi Wikshi, yes, this all makes sense. Thanks for showing me around!' },
  { label: 'shorter', text: 'Makes sense. Thanks!' },
]
let practice: { variant: number; edited: boolean } | null = null
export const inPractice = () => screen === 'tour' && practice !== null
export async function showPractice(variant: number, edited = false) {
  ++gen
  screen = 'tour'
  await ensureMain()
  practice = { variant, edited }
  const v = edited ? { label: 'your edit', text: 'Got it, thank you. Talk soon.' } : PRACTICE[variant]!
  await put('status', 'practice · reply · pretend', INK.secondary)
  await put('meta', rightAlign('nothing leaves', T.meta.w), INK.meta)
  await put('frame', FRAME_TEXT, INK.primary)
  await put('title', edited ? 'edited: warmer, signed off' : 'Wikshi asks: does this make sense?', edited ? INK.primary : INK.secondary)
  await put('body', fit(v.text, T.body.w, 3), INK.body)
  await put('bar', '→ wikshi (pretend)', INK.meta)
  await put('hint', actionBar('send', `draft ${edited ? 3 : variant + 1}/${edited ? 3 : 2}`, 'hold edit'), INK.meta)
  await avatar('needs')
}
/** A gesture on the practice card; returns true when it's done (sent). */
export async function practiceGesture(g: 'tap' | 'up' | 'down' | 'hold'): Promise<boolean> {
  if (!practice) return true
  if (g === 'down' || g === 'up') { await showPractice(practice.variant === 0 ? 1 : 0); return false }
  if (g === 'hold') { await showPractice(practice.variant, true); return false }
  practice = null
  await put('title', 'sent (pretend) · that is all it takes', INK.primary)
  await put('hint', ' ', INK.meta)
  await avatar('done')
  await sleep(1400)
  return true
}

// ---- voice: listening overlay + streamed replies ---------------------------------
/** Kept for the old title overlay: nothing holds the title in voice mode any more. */
async function releaseTitle() {
  if (!voiceTitle) return
  voiceTitle = false
  await putRaw('title', titleSaved.text, titleSaved.ink)
  await flashEdited()
}
let editedNote: { cardId: string; text: string; ask: string } | null = null
/** Shows what the last voice change did, for a few seconds, then the card's ask again. */
async function flashEdited() {
  const n = editedNote
  if (!n || screen !== 'card' || currentCardId !== n.cardId) return
  editedNote = null
  await put('title', n.text, INK.primary)
  setTimeout(() => { if (screen === 'card' && currentCardId === n.cardId && !voiceTitle) void put('title', n.ask, INK.secondary) }, 4000)
}

// ---- voice mode: talking to Wikshi takes the whole lens ----------------------------
// Speaking clears the screen and your words stream in large; while Wikshi works the lens
// is just the companion, animating, and a line of what it's doing; the answer gets the full
// screen; then the lens moves to whatever changed (the edited card, Home) or back to where
// you were. Card and Home updates that arrive mid-conversation wait until then.
let voiceMode = false
let voiceFrom: { screen: string } = { screen: 'home' }
let deferredCard: { card: Card; pos: { index: number; total: number } } | null = null
let deferredClear = false
export const inVoice = () => voiceMode
/** How long the answer stays before the lens moves on: enough to read it, never a wait. */
export const readTime = () => Math.max(3500, Math.min(9000, 1500 + answerText.length * 45))
export function deferCard(card: Card, pos: { index: number; total: number }) { deferredCard = { card, pos }; deferredClear = false }
export function deferClear() { deferredClear = true; deferredCard = null }
/** Leaves voice mode; says where to go: a card that changed, Home, or back (the server knows the card you were on). */
export function exitVoice(): { card?: { card: Card; pos: { index: number; total: number } }; home?: boolean; back?: boolean } {
  if (!voiceMode) return {}
  voiceMode = false
  overlay = false
  ++gen
  const card = deferredCard, clear = deferredClear
  deferredCard = null; deferredClear = false
  if (card) return { card }
  if (clear || voiceFrom.screen === 'home') return { home: true }
  return { back: true }
}
async function enterVoice() {
  if (voiceMode) return
  voiceMode = true
  voiceFrom = { screen }
  deferredCard = null; deferredClear = false
  ++gen
  screen = 'voice'
  await ensureMain()
  currentCardId = null
  cardPaging = null
  for (const sl of ['status', 'meta', 'title', 'body', 'bar', 'frame'] as const) await putRaw(sl, ' ')
  await toStage(true)
}
const WORDS_W = T.body.w - 70 // clear of the companion on the right
const meter = (level: number) => bar(level / 4, 40) // kit glyphs the firmware font actually has
let listenLevel = 0
let listenText = ''
let listenPrompt = 'let go when done'
/** hold = push-to-talk; open = hands-free answer to Wikshi's question. */
export async function showListening(mode: 'hold' | 'open' = 'hold') {
  overlay = true
  listenText = ''
  listenLevel = 0
  listenPrompt = mode === 'open' ? 'just answer   |   tap skip' : 'let go when done'
  clearTimeout(answerTimer)
  await enterVoice()
  screen = 'voice'
  await ensureMain()
  await avatar('listen')
  await putRaw('status', mode === 'open' ? 'your turn' : 'listening', INK.meta)
  // until words arrive, a few things worth saying (your words replace them)
  await putRaw('body', mode === 'open' ? ' ' : fit(voiceFrom.screen === 'card' ? 'say how to change it:\n"make it shorter"\n"say I\'ll call Friday"' : 'ask or tell me:\n"what\'s next today?"\n"remind me at 5"', WORDS_W, 3), INK.secondary)
  await putRaw('bar', ' ')
  await putRaw('hint', `${meter(0)}  ${listenPrompt}`, INK.secondary)
}
export async function setListenLevel(level: number) {
  if (!overlay || level === listenLevel) return
  listenLevel = level
  await putRaw('hint', `${meter(level)}  ${listenPrompt}`, INK.secondary)
}
/** Your words, big, as you say them: the newest lines of what you've said so far. */
export async function setListenText(text: string) {
  if (!overlay) return
  listenText = text
  const pages = paginate(text, WORDS_W, bodyLines())
  await putRaw('body', pages.at(-1)!.replace(/^…\s*/, ''), INK.primary)
}
export async function showThinking(text: string) {
  overlay = true
  await enterVoice()
  screen = 'voice'
  await ensureMain()
  // just the companion working, with what you said above it and what it's doing below
  await putRaw('status', text ? fit(`you: ${text}`, T.status.w, 1) : ' ', INK.meta)
  await putRaw('body', ' ')
  await putRaw('title', 'on it…', INK.secondary)
  await putRaw('hint', ' ')
  await avatar('think')
}
/** What Wikshi is doing while tools run ("rewriting…", "checking Raj's calendar…"): never silently stuck. */
export async function showStatus(text: string) {
  overlay = true
  if (voiceMode && screen === 'voice') await putRaw('title', fit(text, WORDS_W, 1), INK.secondary)
  else await putRaw('hint', fit(text, T.hint.w, 1), INK.secondary)
}
export async function endListening() {
  overlay = false
  if (voiceMode) return // main moves the lens on (exitVoice)
  await putRaw('hint', hintSaved.text, hintSaved.ink)
}

let answerMode: 'toast' | 'screen' | 'title' = 'screen'
let answerText = ''
let answerTimer: ReturnType<typeof setTimeout> | undefined
let answerFromCard = false
/** Where leaving the answer takes you: to what changed, back to the card you were on, or Home. */
const exitLabel = () => (voiceMode && deferredCard ? 'see change' : answerFromCard ? 'back' : 'home')
export async function answerStart(question: string, mode0: 'toast' | 'screen' | 'title') {
  // in voice mode the answer always gets the whole lens; while something runs, it rides on the
  // title line so "▶ undo" stays in sight
  const mode = screen === 'undo' || screen === 'result' ? 'title' : voiceMode ? 'screen' : mode0
  answerMode = mode
  // asked while a card was open: leaving the answer goes back to that card
  if (mode === 'screen') answerFromCard = voiceMode ? voiceFrom.screen === 'card' : screen === 'card' || (screen === 'answer' && answerFromCard)
  answerText = ''
  clearTimeout(answerTimer)
  if (mode === 'screen') {
    ++gen
    screen = 'answer'
    await ensureMain()
    overlay = false
    voiceTitle = false
    await toStage(false)
    await setImage(AC.id, AC.name, await blank(AC.s))
    await put('status', fit(`you: ${question}`, T.status.w, 1), INK.meta)
    await put('meta', ' ')
    await put('frame', FRAME_TEXT, INK.secondary)
    await put('title', ' ')
    await put('body', '▌', INK.primary)
    await put('bar', ' ')
    await put('hint', actionBar(exitLabel(), undefined, 'ask'), INK.meta)
  } else if (mode === 'toast') {
    overlay = true
    await putRaw('hint', '▌', INK.body)
  }
}
export async function answerDelta(text: string) {
  answerText += text
  if (answerMode === 'title') return void (await put('title', fit(answerText, T.title.w, 1), INK.secondary))
  // while it streams, the lens follows the newest words
  if (answerMode === 'screen') await put('body', paginate(answerText, T.body.w, 5).at(-1)!.replace(/^…?/, '') + '▌', INK.primary)
  else await putRaw('hint', fit(answerText, T.hint.w, 1) + '▌', INK.body)
}
export async function answerReset() {
  answerText = ''
  if (answerMode === 'toast') await putRaw('hint', 'thinking…', INK.secondary)
  else if (answerMode === 'title') await put('title', ' ')
  else await put('body', '▌', INK.primary)
}
let answerPages: string[] = []
let answerPage = 0
/** On the answer screen, ↕ moves through a long answer. Returns false when there's nothing to page. */
export async function pageAnswer(delta: number) {
  if (screen !== 'answer' || answerPages.length < 2) return false
  answerPage = Math.max(0, Math.min(answerPages.length - 1, answerPage + delta))
  await put('body', answerPages[answerPage]!, INK.primary)
  await putRaw('hint', actionBar(exitLabel(), `more ${answerPage + 1}/${answerPages.length}`), INK.meta)
  return true
}
export async function answerEnd() {
  if (answerMode === 'title') return
  if (answerMode === 'screen') {
    answerPages = paginate(answerText || '…', T.body.w, bodyLines() + 1)
    answerPage = 0
    await put('body', answerPages[0]!, INK.primary)
    await put('bar', ' ')
    await putRaw('hint', actionBar(exitLabel(), answerPages.length > 1 ? `more 1/${answerPages.length}` : undefined, 'ask'), INK.meta)
    await avatar('idle')
  } else {
    await putRaw('hint', fit(answerText || 'done', T.hint.w, 1), INK.body)
    // your words leave the title as the answer lands, so the change shows while you read it
    await releaseTitle()
    // the note fades back to the screen's own hint after a few seconds
    answerTimer = setTimeout(() => void endListening(), 4500)
  }
}
