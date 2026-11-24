// Pixel-clean sprites for the wikshi avatar ("wiki") and accents.
// Drawn at native size, then quantised to 3 levels (off / glow / on) so the
// G2 shows crisp pixels instead of anti-aliased mush. Every frame is
// pre-rendered once and cached as PNG bytes.

export type WikiState =
  | 'idle' | 'blink' | 'needs' | 'nod' | 'listen' | 'think' | 'done' | 'happy' | 'alert' | 'sleep' | 'breath' | 'look'

const GLOW = 70 // dim level for halos (~4/15 on the panel)

function quantise(c: CanvasRenderingContext2D, w: number, h: number) {
  const img = c.getImageData(0, 0, w, h)
  const d = img.data
  for (let i = 0; i < d.length; i += 4) {
    const v = d[i]!
    const q = v >= 150 ? 255 : v >= 40 ? GLOW : 0
    d[i] = d[i + 1] = d[i + 2] = q
    d[i + 3] = 255
  }
  c.putImageData(img, 0, 0)
}

async function png(cv: HTMLCanvasElement) {
  const b: Blob = await new Promise((r, j) => cv.toBlob(x => (x ? r(x) : j(new Error('toBlob'))), 'image/png'))
  return new Uint8Array(await b.arrayBuffer())
}

function canvas(size: number) {
  const cv = document.createElement('canvas')
  cv.width = cv.height = size
  const c = cv.getContext('2d')!
  c.imageSmoothingEnabled = false
  c.fillStyle = '#000'
  c.fillRect(0, 0, size, size)
  return { cv, c }
}

/** frame: 0..n-1 within the state's short animation */
function drawWiki(c: CanvasRenderingContext2D, s: number, state: WikiState, frame: number) {
  const cx = s / 2
  const cy = s / 2 + (state === 'nod' ? [0, 1, 2, 1][frame % 4]! * (s / 32) : 0)
  const r = s * 0.36
  const stroke = Math.max(2, Math.round(s / 16))

  // breath: a soft halo that swells and fades (idle life on Home)
  if (state === 'breath') {
    const k = [0, 1, 2, 1][frame % 4]!
    if (k > 0) {
      c.strokeStyle = k === 2 ? 'rgb(110,110,110)' : 'rgb(70,70,70)'
      c.lineWidth = Math.max(1, Math.round(s / 24))
      c.beginPath(); c.arc(cx, cy, r + stroke * (1 + k * 0.6), 0, Math.PI * 2); c.stroke()
    }
  }
  // halo (glow level only)
  if (state === 'alert' || state === 'needs' || state === 'listen') {
    c.strokeStyle = 'rgb(90,90,90)'
    c.lineWidth = stroke
    const grow = state === 'listen' ? (frame % 3) * stroke : 0
    c.beginPath(); c.arc(cx, cy, r + stroke * 1.6 + grow, 0, Math.PI * 2); c.stroke()
  }

  // ring
  c.strokeStyle = state === 'sleep' ? 'rgb(120,120,120)' : '#fff'
  c.lineWidth = stroke
  c.beginPath(); c.arc(cx, cy, r, 0, Math.PI * 2); c.stroke()

  // eyes
  const ex = Math.round(r * 0.42)
  const eyeW = stroke
  const eyeH = Math.max(stroke, Math.round(s / 8))
  let ey = Math.round(cy - eyeH / 2)
  let look = 0
  if (state === 'think') { ey -= Math.round(s / 16); look = [-1, 0, 1, 0][frame % 4]! * Math.round(s / 32) }
  if (state === 'needs' || state === 'nod') look = Math.round(s / 32) // glance toward the card (left/down)
  if (state === 'look') look = [-2, 0, 2, 0][frame % 4]! * Math.max(1, Math.round(s / 32))
  c.fillStyle = '#fff'
  for (const side of [-1, 1]) {
    const x = Math.round(cx + side * ex - eyeW / 2 + look)
    if (state === 'blink' || state === 'sleep') {
      c.fillRect(x - stroke / 2, Math.round(cy), eyeW * 2, stroke)
    } else if (state === 'happy' || state === 'done') {
      // ^ eyes
      c.fillRect(x - stroke, ey + stroke, stroke, stroke)
      c.fillRect(x, ey, stroke, stroke)
      c.fillRect(x + stroke, ey + stroke, stroke, stroke)
    } else {
      const grow = state === 'alert' ? stroke : 0
      c.fillRect(x - grow / 2, ey - grow / 2, eyeW + grow, eyeH + grow)
    }
  }

  if (state === 'think') {
    const a = (frame / 4) * Math.PI * 2 - Math.PI / 2
    const d = r + stroke * 2
    c.fillRect(Math.round(cx + Math.cos(a) * d - stroke / 2), Math.round(cy + Math.sin(a) * d - stroke / 2), stroke, stroke)
  }
  if (state === 'happy') {
    c.lineWidth = stroke
    c.beginPath(); c.arc(cx, cy + r * 0.12, r * 0.38, Math.PI * 0.2, Math.PI * 0.8); c.stroke()
  }
}

export const WIKI_FRAMES: Record<WikiState, number> = {
  idle: 1, blink: 1, needs: 1, nod: 4, listen: 3, think: 4, done: 1, happy: 1, alert: 1, sleep: 1, breath: 4, look: 4,
}

const cache = new Map<string, Uint8Array>()

export async function wiki(size: number, state: WikiState, frame = 0) {
  const key = `w${size}${state}${frame % WIKI_FRAMES[state]}`
  const hit = cache.get(key)
  if (hit) return hit
  const { cv, c } = canvas(size)
  drawWiki(c, size, state, frame % WIKI_FRAMES[state])
  quantise(c, size, size)
  const bytes = await png(cv)
  cache.set(key, bytes)
  return bytes
}

/** Tick that draws itself on in `frames` steps (last frame = complete). */
export async function tick(size: number, frame: number, frames = 4) {
  const key = `t${size}${frame}`
  const hit = cache.get(key)
  if (hit) return hit
  const { cv, c } = canvas(size)
  const stroke = Math.max(3, Math.round(size / 10))
  const pts: [[number, number], [number, number], [number, number]] = [
    [size * 0.2, size * 0.52],
    [size * 0.42, size * 0.74],
    [size * 0.82, size * 0.28],
  ]
  const len1 = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1])
  const len2 = Math.hypot(pts[2][0] - pts[1][0], pts[2][1] - pts[1][1])
  let remaining = ((frame + 1) / frames) * (len1 + len2)
  c.strokeStyle = '#fff'
  c.lineWidth = stroke
  c.lineCap = 'square'
  c.beginPath()
  c.moveTo(...pts[0])
  const seg = (a: [number, number], b: [number, number], l: number) => {
    const k = Math.min(1, remaining / l)
    c.lineTo(a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k)
    remaining -= l
  }
  seg(pts[0], pts[1], len1)
  if (remaining > 0) seg(pts[1], pts[2], len2)
  c.stroke()
  quantise(c, size, size)
  const bytes = await png(cv)
  cache.set(key, bytes)
  return bytes
}

export async function blank(size: number) {
  const key = `b${size}`
  const hit = cache.get(key)
  if (hit) return hit
  const { cv } = canvas(size)
  const bytes = await png(cv)
  cache.set(key, bytes)
  return bytes
}
