// Procedural wikshi avatar: a soft orb with two eyes, drawn on a canvas and
// encoded as PNG for updateImageRawData. Black = pixel off on G2, so all
// "light" is additive green; we draw in greyscale and the panel maps it to
// 16 shades of green.

export type AvatarState = 'idle' | 'blink' | 'listen' | 'think' | 'happy' | 'alert' | 'done'

export interface AvatarFrameOpts {
  size: number
  state: AvatarState
  t: number // 0..1 phase within the state's loop
}

const canvas = document.createElement('canvas')
const ctx = canvas.getContext('2d')!

export function drawAvatar({ size, state, t }: AvatarFrameOpts): HTMLCanvasElement {
  canvas.width = size
  canvas.height = size
  const c = size / 2
  const r = size * 0.34
  ctx.fillStyle = '#000'
  ctx.fillRect(0, 0, size, size)

  // Glow halo: breathing in idle, pulsing rings in listen.
  const breathe = 0.5 + 0.5 * Math.sin(t * Math.PI * 2)
  const haloR = r * (state === 'listen' ? 1.25 + 0.25 * breathe : 1.15 + 0.06 * breathe)
  const g = ctx.createRadialGradient(c, c, r * 0.7, c, c, haloR * 1.15)
  g.addColorStop(0, `rgba(255,255,255,${state === 'alert' ? 0.55 : 0.28})`)
  g.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = g
  ctx.beginPath()
  ctx.arc(c, c, haloR * 1.15, 0, Math.PI * 2)
  ctx.fill()

  // Body: dim fill + bright rim.
  ctx.fillStyle = '#1c1c1c'
  ctx.beginPath()
  ctx.arc(c, c, r, 0, Math.PI * 2)
  ctx.fill()
  ctx.lineWidth = Math.max(1.5, size * 0.035)
  ctx.strokeStyle = '#e8e8e8'
  ctx.stroke()

  if (state === 'listen') {
    for (let i = 0; i < 2; i++) {
      const p = (t + i * 0.5) % 1
      ctx.strokeStyle = `rgba(255,255,255,${(1 - p) * 0.8})`
      ctx.lineWidth = Math.max(1, size * 0.02)
      ctx.beginPath()
      ctx.arc(c, c, r * (1.1 + p * 0.35), 0, Math.PI * 2)
      ctx.stroke()
    }
  }

  // Eyes
  const ex = r * 0.38
  const ey = state === 'think' ? -r * 0.18 : -r * 0.05
  const eyeR = Math.max(1.5, size * 0.055)
  ctx.fillStyle = '#fff'
  ctx.strokeStyle = '#fff'
  ctx.lineWidth = Math.max(1.5, size * 0.04)
  ctx.lineCap = 'round'
  const look = state === 'think' ? Math.sin(t * Math.PI * 2) * r * 0.12 : 0
  for (const side of [-1, 1]) {
    const x = c + side * ex + look
    const y = c + ey
    if (state === 'blink') {
      ctx.beginPath()
      ctx.moveTo(x - eyeR, y)
      ctx.lineTo(x + eyeR, y)
      ctx.stroke()
    } else if (state === 'happy' || state === 'done') {
      ctx.beginPath()
      ctx.arc(x, y + eyeR * 0.6, eyeR * 1.1, Math.PI * 1.15, Math.PI * 1.85)
      ctx.stroke()
    } else {
      ctx.beginPath()
      ctx.arc(x, y, state === 'alert' ? eyeR * 1.25 : eyeR, 0, Math.PI * 2)
      ctx.fill()
    }
  }

  // Mouth / accents
  if (state === 'happy') {
    ctx.beginPath()
    ctx.arc(c, c + r * 0.15, r * 0.28, Math.PI * 0.15, Math.PI * 0.85)
    ctx.stroke()
  }
  if (state === 'think') {
    const a = t * Math.PI * 2
    ctx.beginPath()
    ctx.arc(c + Math.cos(a) * r * 1.35, c + Math.sin(a) * r * 1.35, eyeR * 0.9, 0, Math.PI * 2)
    ctx.fill()
  }
  if (state === 'done') {
    ctx.beginPath()
    ctx.moveTo(c - r * 0.22, c + r * 0.3)
    ctx.lineTo(c - r * 0.04, c + r * 0.46)
    ctx.lineTo(c + r * 0.28, c + r * 0.16)
    ctx.stroke()
  }
  return canvas
}

export async function toPng(cv: HTMLCanvasElement): Promise<Uint8Array> {
  const blob: Blob = await new Promise((res, rej) => cv.toBlob(b => (b ? res(b) : rej(new Error('toBlob'))), 'image/png'))
  return new Uint8Array(await blob.arrayBuffer())
}

export async function avatarPng(opts: AvatarFrameOpts) {
  return toPng(drawAvatar(opts))
}
