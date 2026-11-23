// wikshi lab: probes what G2 can actually do (glyphs, brightness, borders,
// image frame rate, text animation, input + IMU). Swipe = change page,
// tap = page action, double-tap = exit.
import {
  TextContainerProperty,
  ImageContainerProperty,
  OsEventTypeList,
  ImuReportPace,
} from '@evenrealities/even_hub_sdk'
import { bridge, showPage, setText, setImage, log, timed, W, H } from './bridge'
import { avatarPng, type AvatarState } from './avatar'
import { showcase } from './showcase'

// Hidden full-screen capture layer: keeps the firmware from scrolling
// visible text and swallowing swipes.
const captureLayer = () =>
  new TextContainerProperty({
    xPosition: 0, yPosition: 0, width: W, height: H,
    borderWidth: 0, borderColor: 0, paddingLength: 0,
    containerID: 1, containerName: 'cap', content: ' ', isEventCapture: 1,
  })

const text = (id: number, name: string, x: number, y: number, w: number, h: number, content: string, extra: Partial<TextContainerProperty> = {}) =>
  new TextContainerProperty({
    xPosition: x, yPosition: y, width: w, height: h,
    borderWidth: 0, borderColor: 0, paddingLength: 4,
    containerID: id, containerName: name, content, isEventCapture: 0, ...extra,
  })

const image = (id: number, name: string, x: number, y: number, w: number, h: number) =>
  new ImageContainerProperty({ xPosition: x, yPosition: y, width: w, height: h, containerID: id, containerName: name })

let gen = 0 // bumps on every page change; loops check it to stop
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

interface Page {
  name: string
  enter(g: number): Promise<void>
  tap?(g: number): Promise<void>
}

// ---------------------------------------------------------------- pages
const glyphs: Page = {
  name: 'glyphs',
  async enter() {
    const lines = [
      '1 GLYPHS  ascii: The quick brown fox 0123456789',
      'arrows  ← ↑ → ↓ ↔ ↩ ⇢ ➜ ▶ ◀ ▲ ▼ ›‹ »«',
      'shapes  ● ○ ◉ ◎ ◆ ◇ ■ □ ▪ ▫ ★ ☆ ✓ ✗ ✔ ✕',
      'blocks  █ ▓ ▒ ░ ▁▂▃▄▅▆▇ ▏▎▍▌▋▊▉',
      'box     ┌─┬─┐ │ ├┼┤ └─┴─┘ ╭─╮ ╰─╯ ═ ║',
      'spin    ◐◓◑◒ ◴◷◶◵ ◜◝◞◟ ▖▘▝▗ ⬤ ◯ ⦿ ∙ ⁘ ⁙ ⋮ ⋰',
      'misc    · • … ⋯ — – ¶ § ° ± × ÷ ≈ ≠ ∞ ⌘ ⏎',
      'emoji   🙂 👋 ✅ 🔥 ⚡ ⏳ ⌛ ☕ ✈ ☎ ✎ ✂ ♥ ☀',
      'accent  é ñ ü ø å ç ß  Ελλ Кир 中文 日本 한국',
    ]
    await showPage({ textObject: [captureLayer(), text(2, 'g', 0, 0, W, H, lines.join('\n'), { paddingLength: 6 })] })
  },
}

const styles: Page = {
  name: 'styles',
  async enter() {
    const rows = [0, 1, 2, 3, 4].map((b, i) =>
      text(2 + i, `b${b}`, 8, 8 + i * 40, 250, 36, `brightness ${b}  ██ wikshi`, { textColor: b, borderWidth: 0 }),
    )
    const boxes = [
      text(7, 'box1', 280, 8, 288, 80, 'border 1 · radius 0\npad 4', { borderWidth: 1, borderColor: 15, borderRadius: 0 }),
      text(8, 'box2', 280, 100, 288, 80, 'border 2 · radius 10\npad 10 · color 8', { borderWidth: 2, borderColor: 8, borderRadius: 10, paddingLength: 10 }),
    ]
    await showPage({ textObject: [captureLayer(), ...rows, ...boxes] })
    log('styles: textColor 0-4 rows, borders 1/2, radius 0/10')
  },
}

// Avatar: tap cycles container size; frames stream as fast as the bridge allows.
const AV_SIZES = [48, 96, 144]
let avSizeIdx = 1
const avatar: Page = {
  name: 'avatar',
  async enter(g) {
    const s = AV_SIZES[avSizeIdx]
    await showPage({
      textObject: [captureLayer(), text(2, 'info', 170, 20, 400, 250, `3 AVATAR ${s}x${s}\nmeasuring…`)],
      imageObject: [image(3, 'av', 20, Math.round((H - s) / 2), s, s)],
    })
    const states: AvatarState[] = ['idle', 'blink', 'idle', 'listen', 'listen', 'think', 'think', 'happy', 'done', 'alert']
    let n = 0
    let total = 0
    let worst = 0
    for (let i = 0; g === gen; i++) {
      const state = states[Math.floor(i / 6) % states.length]
      const png = await avatarPng({ size: s, state, t: (i % 6) / 6 })
      const [res, ms] = await timed('img', () => setImage(3, 'av', png))
      if (g !== gen) break
      await sleep(Math.max(0, 125 - ms)) // pace at ~8 fps max
      n++; total += ms; worst = Math.max(worst, ms)
      if (n % 24 === 0) {
        const avg = total / n
        await setText(2, 'info', `3 AVATAR ${s}x${s} (tap: size)\nstate: ${state}\nframes: ${n}\navg ${avg.toFixed(0)}ms  (~${(1000 / avg).toFixed(1)} fps)\nworst ${worst.toFixed(0)}ms\npng ${png.length} bytes\nlast: ${res}`)
        log(`avatar ${s}px n=${n} avg=${avg.toFixed(1)}ms worst=${worst.toFixed(0)} png=${png.length}B res=${res}`)
      }
    }
  },
  async tap() {
    avSizeIdx = (avSizeIdx + 1) % AV_SIZES.length
    await go(page)
  },
}

// Text motion: fade via textColor, typewriter, braille spinner, progress bar.
const motion: Page = {
  name: 'motion',
  async enter(g) {
    await showPage({
      textObject: [
        captureLayer(),
        text(2, 'fade', 8, 8, 560, 40, 'Maya is waiting · reply', { textColor: 0 }),
        text(3, 'type', 8, 56, 560, 80, ''),
        text(4, 'spin', 8, 150, 560, 40, ''),
        text(5, 'bar', 8, 196, 560, 40, ''),
        text(6, 'stat', 8, 244, 560, 40, '4 MOTION measuring…', { textColor: 2 }),
      ],
    })
    const msg = 'Draft: "Here it is. v3 attached, key change is slide 6."'
    const spin = '◐◓◑◒'
    let calls = 0
    let total = 0
    const t = async (fn: () => Promise<unknown>) => {
      const [, ms] = await timed('t', fn)
      calls++; total += ms
    }
    while (g === gen) {
      for (const b of [0, 1, 2, 3, 4]) { if (g !== gen) return; await t(() => setText(2, 'fade', 'Maya is waiting · reply', b)); await sleep(60) }
      for (let i = 0; i <= msg.length && g === gen; i += 3) await t(() => setText(3, 'type', msg.slice(0, i) + (i < msg.length ? '▌' : '')))
      for (let i = 0; i < 20 && g === gen; i++) {
        await t(() => setText(4, 'spin', `${spin[i % spin.length]} wikshi is preparing 2 items`))
        const p = Math.round((i / 19) * 20)
        await t(() => setText(5, 'bar', `${'━'.repeat(p)}${'─'.repeat(20 - p)}  sending in ${Math.ceil((19 - i) / 4)}`))
      }
      await t(() => setText(6, 'stat', `4 MOTION  upgrades=${calls} avg=${(total / calls).toFixed(0)}ms`, 2))
      log(`motion upgrades=${calls} avg=${(total / calls).toFixed(1)}ms`)
      for (const b of [4, 3, 2, 1, 0]) { if (g !== gen) return; await t(() => setText(2, 'fade', 'Maya is waiting · reply', b)); await sleep(60) }
      await sleep(400)
    }
  },
}

// Input + IMU logger. Tap toggles IMU streaming.
let imuOn = false
const inputLines: string[] = []
const pushInput = async (line: string) => {
  inputLines.unshift(line)
  inputLines.length = Math.min(inputLines.length, 8)
  if (pages[page].name === 'input') await setText(2, 'log', `5 INPUT (tap: IMU ${imuOn ? 'on' : 'off'})\n` + inputLines.join('\n'))
}
const input: Page = {
  name: 'input',
  async enter() {
    await showPage({ textObject: [captureLayer(), text(2, 'log', 0, 0, W, H, '5 INPUT (tap: IMU off)\nswipe / hold / tap…')] })
  },
  async tap() {
    imuOn = !imuOn
    const ok = await bridge.imuControl(imuOn, ImuReportPace.P200)
    await pushInput(`imuControl(${imuOn}) -> ${ok}`)
  },
}

// 16-step grey ramp (0..255) to see how image greys map to the panel.
const ramp: Page = {
  name: 'ramp',
  async enter() {
    await showPage({
      textObject: [captureLayer(), text(2, 'lbl', 0, 200, W, 80, '6 RAMP  top: 16 steps 0→255 · bottom: dither 50% / 25% / 12%')],
      imageObject: [image(3, 'r1', 0, 20, 288, 80), image(4, 'r2', 288, 20, 288, 80), image(5, 'd', 0, 110, 288, 80)],
    })
    const cv = document.createElement('canvas')
    const c = cv.getContext('2d')!
    const png = async () => new Uint8Array(await (await new Promise<Blob>(r => cv.toBlob(b => r(b!), 'image/png'))).arrayBuffer())
    for (const [id, name, from] of [[3, 'r1', 0], [4, 'r2', 8]] as const) {
      cv.width = 288; cv.height = 80
      for (let i = 0; i < 8; i++) {
        const v = Math.round(((from + i) / 15) * 255)
        c.fillStyle = `rgb(${v},${v},${v})`
        c.fillRect(i * 36, 0, 36, 80)
      }
      log(`ramp ${name}:`, await setImage(id, name, await png()))
    }
    cv.width = 288; cv.height = 80
    c.fillStyle = '#000'; c.fillRect(0, 0, 288, 80)
    const img = c.getImageData(0, 0, 288, 80)
    for (let y = 0; y < 80; y++) for (let x = 0; x < 288; x++) {
      const band = Math.floor(x / 96)
      const on = band === 0 ? (x + y) % 2 === 0 : band === 1 ? x % 2 === 0 && y % 2 === 0 : x % 4 === 0 && y % 2 === 0
      const k = (y * 288 + x) * 4
      img.data[k] = img.data[k + 1] = img.data[k + 2] = on ? 255 : 0
      img.data[k + 3] = 255
    }
    c.putImageData(img, 0, 0)
    log('ramp dither:', await setImage(5, 'd', await png()))
  },
}

const pages: Page[] = [showcase, glyphs, styles, avatar, motion, input, ramp]
let page = 0

async function go(i: number) {
  page = (i + pages.length) % pages.length
  const g = ++gen
  log(`page -> ${pages[page].name}`)
  pages[page].enter(g).catch(e => log('enter error', e))
}

// ---------------------------------------------------------------- events
const typeOf = (env?: { eventType?: OsEventTypeList }) => (env ? env.eventType ?? OsEventTypeList.CLICK_EVENT : null)

bridge.onEvenHubEvent(ev => {
  const sys = typeOf(ev.sysEvent)
  const txt = typeOf(ev.textEvent)
  const src = ev.sysEvent?.eventSource
  if (sys === OsEventTypeList.IMU_DATA_REPORT) {
    const d = ev.sysEvent?.imuData
    pushInput(`imu x=${d?.x?.toFixed(2)} y=${d?.y?.toFixed(2)} z=${d?.z?.toFixed(2)}`)
    return
  }
  const kind = sys ?? txt
  if (kind !== null && pages[page].name === 'input') {
    pushInput(`${ev.sysEvent ? 'sys' : 'text'} ${OsEventTypeList[kind as number] ?? kind} src=${src ?? '-'}`)
  }
  log('event', JSON.stringify(ev).slice(0, 200))

  if (sys === OsEventTypeList.DOUBLE_CLICK_EVENT || txt === OsEventTypeList.DOUBLE_CLICK_EVENT) {
    bridge.shutDownPageContainer(1)
    return
  }
  if (txt === OsEventTypeList.SCROLL_BOTTOM_EVENT || sys === OsEventTypeList.SCROLL_BOTTOM_EVENT) return void go(page + 1)
  if (txt === OsEventTypeList.SCROLL_TOP_EVENT || sys === OsEventTypeList.SCROLL_TOP_EVENT) return void go(page - 1)
  if (sys === OsEventTypeList.CLICK_EVENT || txt === OsEventTypeList.CLICK_EVENT) {
    pages[page].tap?.(gen).catch(e => log('tap error', e))
  }
})

// Expose for automation / debugging from the console.
;(window as any).lab = { go, pages: pages.map(p => p.name) }

document.querySelector<HTMLDivElement>('#app')!.innerHTML =
  '<main style="margin:auto;padding:24px;text-align:center"><h1 style="font-size:18px">wikshi lab</h1><p style="color:#919191">Swipe to change page · tap for page action · double-tap to exit</p></main>'

await go(0)
