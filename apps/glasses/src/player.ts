import { AgentPlayer } from '@deepgram/agents'

// Spoken replies, played by Deepgram's AgentPlayer (gapless PCM queue with
// instant interrupt). The G2 has no speaker, but this app runs in the phone's
// WebView, so audio comes out of the phone or whatever earbuds it uses.
// WebViews only allow audio after a tap on the phone: it's opt-in there.

const player = new AgentPlayer({ sampleRate: 24_000 })
let enabled = false
let carry: number | null = null // a frame can split a 16-bit sample; keep the odd byte
let lastChunkAt = 0

export const sound = { get on() { return enabled } }

/** Must run inside a phone tap (autoplay policy): queuing a silent frame creates and resumes the audio context. */
export function unlock() {
  player.unmute()
  player.queue(new Int16Array(240).buffer)
  enabled = true
  return true
}

export function disable() {
  player.interrupt()
  player.mute()
  enabled = false
}

/** Queue one chunk of base64 s16le PCM. */
export function enqueue(b64: string) {
  if (!enabled) return
  const bin = atob(b64)
  const bytes: number[] = carry === null ? [] : [carry]
  for (let i = 0; i < bin.length; i++) bytes.push(bin.charCodeAt(i))
  carry = bytes.length % 2 ? bytes.pop()! : null
  if (!bytes.length) return
  player.queue(new Uint8Array(bytes).buffer)
  lastChunkAt = Date.now()
}

/** Barge-in: silence now, drop everything queued. */
export function stop() {
  carry = null
  player.interrupt()
}

/** 0–1 loudness of what's playing: the avatar can "talk" with it. */
export const level = () => player.getOutputVolume()

/** Resolves once Wikshi has finished talking (nothing queued, no new audio for a beat). */
export async function idle(maxMs = 20_000) {
  const t0 = Date.now()
  await new Promise(r => setTimeout(r, 250)) // the first chunk may still be on its way
  while (Date.now() - t0 < maxMs) {
    if (player.getRemainingPlaybackTime() === 0 && Date.now() - lastChunkAt > 400) return
    await new Promise(r => setTimeout(r, 100))
  }
}
