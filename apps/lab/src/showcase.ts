// wikshi showcase: one fixed skeleton (8 text + 2 image boxes), never
// rebuilt after entry. Every transition is a text/brightness update or a
// small sprite swap, so nothing flickers on hardware.
import { TextContainerProperty, ImageContainerProperty } from '@evenrealities/even_hub_sdk'
import { getTextWidth, pxTruncate } from '@evenrealities/pretext'
import { showPage, setText, setImage, log } from './bridge'
import { wiki, tick, blank, type WikiState } from './sprites'

const INK = { primary: 4, body: 3, secondary: 2, meta: 1, ghost: 0 }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

// ---- skeleton -------------------------------------------------------------
const FRAME = { x: 6, y: 32, w: 570, cols: 26, rows: 6 } // 20px box glyphs
const row = (k: number) => FRAME.y + 27 * k
const T = {
  cap: [1, 'cap'], status: [2, 'status'], frame: [3, 'frame'], title: [4, 'title'],
  meta: [5, 'meta'], body: [6, 'body'], bar: [7, 'bar'], hint: [8, 'hint'],
} as const
type Slot = keyof typeof T

const box = (s: Slot, x: number, y: number, w: number, h: number, content = ' ', ink = INK.body, cap = 0) =>
  new TextContainerProperty({
    xPosition: x, yPosition: y, width: w, height: h, borderWidth: 0, borderColor: 0, paddingLength: 0,
    containerID: T[s][0], containerName: T[s][1], content, textColor: ink, isEventCapture: cap,
  })

const AV = { id: 9, name: 'wiki', x: 540, y: 0, s: 32 }
const AC = { id: 10, name: 'accent', x: 498, y: row(2) + 4, s: 48 }

function frameText(visible = true) {
  if (!visible) return ' '
  // Sides are left open: '│' doesn't span the full 27px line, so it reads as
  // dashes. Rounded top/bottom rules alone give a cleaner card.
  const side = ' '
  return ['╭' + '─'.repeat(FRAME.cols) + '╮', ...Array(FRAME.rows).fill(side), '╰' + '─'.repeat(FRAME.cols) + '╯'].join('\n')
}

/** Right-align within a box of width w using 5px spaces. */
const rightAlign = (text: string, w: number) => ' '.repeat(Math.max(0, Math.floor((w - getTextWidth(text) - 4) / 5))) + text

// ---- primitives -------------------------------------------------------------
let gen = 0
let alive = (g: number) => g === gen
const current: Partial<Record<Slot, string>> = {}
const put = (s: Slot, content: string, ink?: number) => {
  current[s] = content || ' '
  return setText(T[s][0], T[s][1], content || ' ', ink)
}

async function fade(s: Slot, content: string, from: number, to: number, stepMs: number, g: number) {
  const dir = from <= to ? 1 : -1
  for (let b = from; alive(g); b += dir) {
    await put(s, content, b)
    if (b === to) break
    await sleep(stepMs)
  }
}

let avatarState: WikiState = 'idle'
async function avatar(state: WikiState, frame = 0) {
  avatarState = state
  await setImage(AV.id, AV.name, await wiki(AV.s, state, frame))
}
async function avatarAnim(state: WikiState, frames: number, fps: number, g: number, loops = 1) {
  for (let i = 0; i < frames * loops && alive(g); i++) {
    await avatar(state, i)
    await sleep(1000 / fps)
  }
}

let tapResolve: (() => void) | null = null
function waitTap(ms: number, g: number, idleBlink = false) {
  return new Promise<void>(resolve => {
    let done = false
    const finish = () => { if (!done) { done = true; tapResolve = null; resolve() } }
    tapResolve = finish
    setTimeout(finish, ms)
    if (idleBlink) {
      ;(async () => {
        while (!done && alive(g)) {
          await sleep(2200 + Math.random() * 1500)
          if (done || !alive(g) || avatarState !== 'idle') continue
          await avatar('blink'); await sleep(140)
          if (!done && alive(g)) await avatar('idle')
        }
      })()
    }
  })
}

// ---- scenes -------------------------------------------------------------
async function ambient(g: number, count: number) {
  await put('status', rightAlign(count ? `${count}` : ' ', 520), INK.secondary)
  await avatar('idle')
  await waitTap(4500, g, true)
}

async function glance(g: number, line: string) {
  await avatar('needs')
  await avatarAnim('nod', 4, 6, g)
  await avatar('needs')
  // ambient arrival: slow fade (~1.5s)
  await fade('status', line, 0, INK.primary, 300, g)
  await waitTap(2500, g)
}

interface Card {
  status: string; title: string; meta: string; quote: string; draft: string; hint: string
  sending: string; sent: string
}

async function focus(g: number, c: Card) {
  // frame appears dim, then focus ring brightens instantly
  await put('frame', frameText(), INK.meta)
  await fade('status', c.status, INK.primary, INK.secondary, 60, g)
  await put('frame', frameText(), INK.primary)
  await fade('title', pxTruncate(c.title, 330), 0, INK.primary, 60, g)
  await put('meta', rightAlign(c.meta, 180), INK.meta)
  await fade('body', c.quote, 0, INK.secondary, 60, g)
  // AI draft types itself
  const head = c.quote + '\n'
  for (let i = 0; alive(g); i = Math.min(i + 3, c.draft.length)) {
    const done = i >= c.draft.length
    await put('body', head + 'Draft  ' + c.draft.slice(0, i) + (done ? '' : '▌'), INK.body)
    if (done) break
    await sleep(1000 / 15)
  }
  await fade('hint', c.hint, 0, INK.meta, 80, g)
  await waitTap(3500, g) // tap = approve
}

async function send(g: number, c: Card) {
  await put('hint', 'tap to undo', INK.meta)
  await fade('body', c.sending, INK.body, INK.body, 0, g)
  await avatar('think')
  const N = 26
  for (let i = 0; i <= N && alive(g); i++) {
    await put('bar', '━'.repeat(N - i) + '─'.repeat(i), INK.secondary)
    await avatar('think', i)
    await sleep(5000 / N / 2.5) // demo: 2s instead of 5s
  }
  await put('bar', ' ')
  for (let f = 0; f < 4 && alive(g); f++) {
    await setImage(AC.id, AC.name, await tick(AC.s, f))
    await sleep(70)
  }
  await put('body', c.sent, INK.body)
  await avatar('done')
  await put('hint', ' ')
  // settle: focus ring relaxes
  for (const b of [INK.primary, INK.body, INK.secondary]) { await put('frame', frameText(), b); await sleep(100) }
  await sleep(1400)
}

async function clearCard(g: number) {
  // fade the card's text out (keeps its content), then blank it
  for (const s of ['title', 'meta', 'body'] as const) await fade(s, current[s] ?? ' ', INK.secondary, 0, 30, g)
  await setImage(AC.id, AC.name, await blank(AC.s))
  await fade('frame', frameText(), INK.secondary, 0, 60, g)
  await put('frame', ' ')
  await put('title', ' '); await put('meta', ' '); await put('body', ' ')
}

async function allClear(g: number) {
  await avatar('happy')
  await fade('status', 'Nothing needs you · next 14:00 Dana', 0, INK.secondary, 300, g)
  await sleep(2500)
  await avatar('idle')
  await fade('status', 'Nothing needs you · next 14:00 Dana', INK.secondary, 0, 120, g)
  await put('status', ' ')
}

const CARDS: Card[] = [
  {
    status: 'Before meeting · Maya 14:00',
    title: 'Maya Chen · Investor',
    meta: '2h ago',
    quote: '"Can you send the updated deck before Thu?"',
    draft: 'Here it is: v3 attached, key change is slide 6.',
    hint: 'tap send · hold edit · ↓ skip',
    sending: 'Sending to maya@northwind.vc …\nwith Pricing deck v3',
    sent: 'Sent · verified in Gmail\nPricing deck v3 shared',
  },
  {
    status: 'Free until 14:00',
    title: 'Raj Patel wants 30 min',
    meta: 'pricing',
    quote: 'A  Tue 10:00 NY · 15:00 London\nB  Wed 09:30 NY · 14:30 London',
    draft: 'Tuesday 10:00 your time works, invite coming.',
    hint: 'tap slot A · ↓ slot B · hold edit',
    sending: 'Replying to Raj + holding Tue 15:00 …',
    sent: 'Booked · Tue 15:00 London\nInvite accepted by calendar check',
  },
]

export const showcase = {
  name: 'showcase',
  async enter(g: number) {
    gen = g
    await showPage({
      textObject: [
        box('cap', 0, 0, 576, 288, ' ', 0, 1),
        box('status', 12, 2, 520, 27, ' ', INK.secondary),
        box('frame', FRAME.x, FRAME.y, FRAME.w, 27 * (FRAME.rows + 2), ' ', INK.secondary),
        box('title', 34, row(1), 330, 27, ' ', INK.primary),
        box('meta', 370, row(1), 180, 27, ' ', INK.meta),
        box('body', 34, row(2), 456, 27 * 4, ' ', INK.body),
        box('bar', 34, row(6), 520, 27, ' ', INK.secondary),
        box('hint', 12, 258, 552, 27, ' ', INK.meta),
      ],
      imageObject: [
        new ImageContainerProperty({ xPosition: AV.x, yPosition: AV.y, width: AV.s, height: AV.s, containerID: AV.id, containerName: AV.name }),
        new ImageContainerProperty({ xPosition: AC.x, yPosition: AC.y, width: AC.s, height: AC.s, containerID: AC.id, containerName: AC.name }),
      ],
    })
    // warm the sprite cache so animation never waits on encoding
    const states: WikiState[] = ['idle', 'blink', 'needs', 'nod', 'listen', 'think', 'done', 'happy', 'alert', 'sleep']
    for (const s of states) for (let f = 0; f < 4; f++) await wiki(AV.s, s, f)
    for (let f = 0; f < 4; f++) await tick(AC.s, f)
    await setImage(AC.id, AC.name, await blank(AC.s))
    log('showcase ready')

    while (alive(g)) {
      await ambient(g, CARDS.length)
      for (const [i, c] of CARDS.entries()) {
        if (!alive(g)) return
        if (i === 0) await glance(g, 'Maya is waiting · reply')
        await focus(g, c)
        await send(g, c)
        await clearCard(g)
        if (i < CARDS.length - 1) { await put('status', rightAlign(`${CARDS.length - i - 1}`, 520), INK.secondary); await avatar('needs'); await sleep(600) }
      }
      await allClear(g)
    }
  },
  async tap() {
    tapResolve?.()
  },
}
