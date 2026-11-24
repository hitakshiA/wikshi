// Renders open-bot-avatar (MIT, github.com/DominikScholz/open-bot-avatar)
// frames for the G2 lens: SVG → canvas → 4 green levels → PNG.
// The library owns blinking, eye wander, moods and per-state motion; we just
// pick the state and advance its clock.
import { renderAvatarSvg, examples, type AvatarDefinition, type AvatarState, type AvatarMood } from 'open-bot-avatar'
import { GALLERY, DEFAULT_AVATAR } from '@wikshi/shared'
import type { AvatarState as WikshiState } from '@wikshi/shared'

const DEFS = new Map<string, AvatarDefinition>()
for (const d of [...GALLERY, ...examples] as AvatarDefinition[]) DEFS.set(d.id, d)
export const avatarIds = () => [...DEFS.keys()]
export const avatarName = (id: string) => DEFS.get(id)?.name ?? id
export const hasAvatar = (id: string) => DEFS.has(id)

// On an additive display a lit body is glare; keep it a dim glow with bright eyes.
const BODY = '#6a6a6a'
const EYES = '#ffffff'

/** Wikshi lens states → open-bot-avatar state + mood. */
export function mapState(s: WikshiState | 'breath' | 'look'): { state: AvatarState; mood: AvatarMood; still?: boolean } {
  switch (s) {
    case 'needs': case 'nod': return { state: 'waiting', mood: 'neutral' }
    case 'think': return { state: 'thinking', mood: 'neutral' }
    case 'listen': return { state: 'working', mood: 'neutral' }
    case 'done': return { state: 'done', mood: 'happy' }
    case 'happy': return { state: 'idle', mood: 'happy' }
    case 'alert': return { state: 'blocked', mood: 'neutral' }
    case 'sleep': return { state: 'idle', mood: 'neutral', still: true }
    default: return { state: 'idle', mood: 'neutral' }
  }
}

const canvas = document.createElement('canvas')
const ctx = canvas.getContext('2d', { willReadFrequently: true })!

async function svgToImage(svg: string) {
  const img = new Image()
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
  await img.decode()
  return img
}

/**
 * Outline style for the lens: the silhouette becomes a bright rim (2px), the
 * inside stays dark (nothing lit = transparent on G2), and the eyes/marks stay
 * bright. Body pixels are the dim grey we render with; eyes are white.
 */
function quantise(w: number, h: number) {
  const im = ctx.getImageData(0, 0, w, h)
  const d = im.data
  const lum = new Float32Array(w * h)
  for (let i = 0; i < w * h; i++) lum[i] = 0.3 * d[i * 4]! + 0.59 * d[i * 4 + 1]! + 0.11 * d[i * 4 + 2]!
  const body = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && lum[y * w + x]! > 40
  const ring = Math.max(1, Math.round(w / 40)) // rim thickness scales with size
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x
    const v = lum[i]!
    let q = 0
    if (v > 170) q = 255 // eyes and state marks (dots, "!") stay bright
    else if (body(x, y)) {
      // rim: a body pixel within `ring` px of the outside
      let edge = false
      for (let dy = -ring; dy <= ring && !edge; dy++) for (let dx = -ring; dx <= ring && !edge; dx++) if (!body(x + dx, y + dy)) edge = true
      q = edge ? 235 : 0
    }
    d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = q
    d[i * 4 + 3] = 255
  }
  ctx.putImageData(im, 0, 0)
}

async function toPng() {
  const b: Blob = await new Promise((res, rej) => canvas.toBlob(x => (x ? res(x) : rej(new Error('toBlob'))), 'image/png'))
  return new Uint8Array(await b.arrayBuffer())
}

const cache = new Map<string, Uint8Array>()
const MAX_CACHE = 400

/**
 * One avatar frame. `canvasSize` is the image container; `drawSize` the avatar
 * within it (smaller = zoomed out, for transitions). `time`/`stateAge` in seconds.
 */
export async function frame(opts: {
  id: string; canvasSize: number; drawSize?: number; state: WikshiState | 'breath' | 'look'
  time: number; stateAge?: number; gaze?: { x: number; y: number }
}) {
  const def = DEFS.get(opts.id) ?? DEFS.get(DEFAULT_AVATAR)!
  const m = mapState(opts.state)
  const draw = opts.drawSize ?? opts.canvasSize
  const t = Math.round(opts.time * 8) / 8 // 8 steps/s is plenty on G2
  const key = `${def.id}|${opts.canvasSize}|${draw}|${m.state}|${m.mood}|${t}|${Math.round((opts.stateAge ?? 0) * 8)}|${opts.gaze?.x ?? ''},${opts.gaze?.y ?? ''}|${m.still ? 1 : 0}`
  const hit = cache.get(key)
  if (hit) return hit
  const svg = renderAvatarSvg(def, {
    color: BODY, eyeColor: EYES, size: draw, time: t, state: m.state, mood: m.mood, depth: 4,
    ...(opts.stateAge !== undefined ? { stateAge: opts.stateAge } : {}),
    ...(opts.gaze ? { gaze: opts.gaze } : {}),
    ...(m.still ? { reducedMotion: true } : {}),
  })
  canvas.width = canvas.height = opts.canvasSize
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, opts.canvasSize, opts.canvasSize)
  const img = await svgToImage(svg)
  const off = (opts.canvasSize - draw) / 2
  ctx.drawImage(img, off, off, draw, draw)
  quantise(opts.canvasSize, opts.canvasSize)
  const png = await toPng()
  if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value!)
  cache.set(key, png)
  return png
}
