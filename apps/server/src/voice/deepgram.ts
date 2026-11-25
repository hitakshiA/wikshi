import { DeepgramClient } from '@deepgram/sdk'
import { config } from '../config.ts'
import { log } from '../log.ts'

// Speech in and out through Deepgram's official SDK.
// - Ears: Flux (listen v2), a conversational recogniser that also decides when
//   a turn is over from words + prosody. Hold-to-talk ends the turn ourselves
//   with ForceEndTurn on release; hands-free lets Flux decide.
// - Voice: Flux TTS (speak v2), streamed sentence by sentence, with Interrupt
//   for barge-in. The G2 has no speaker: audio goes to the phone/earbuds.

const dg = new DeepgramClient({ apiKey: config.DEEPGRAM_API_KEY })

export interface Turn {
  send(pcm: Buffer): void
  /** Push-to-talk release: the user says the turn is over. */
  end(): void
  close(): void
}

/**
 * One user turn. `onEnd` fires exactly once with the final transcript ('' if
 * nothing was said within `idleMs`).
 */
export function listenTurn(opts: {
  keyterms: string[]
  idleMs?: number
  /** push-to-talk: a pause is not the end; only release (end()) is. Flux's own end-of-turn just closes a sentence. */
  hold?: boolean
  onPartial: (text: string) => void
  onEnd: (text: string) => void
}): Turn {
  let done = false
  let spoke = false
  let last = ''
  let said = '' // sentences already closed by Flux while the user keeps holding
  let ended = false
  const all = () => `${said} ${last}`.trim()
  let ready = false
  const early: Buffer[] = []
  let sock: Awaited<ReturnType<typeof dg.listen.v2.connect>> | null = null
  let endTimer: ReturnType<typeof setTimeout> | undefined
  const finish = (text: string) => {
    if (done) return
    done = true
    clearTimeout(idle)
    clearTimeout(endTimer)
    try { sock?.sendCloseStream({ type: 'CloseStream' }) } catch {}
    setTimeout(() => { try { sock?.close() } catch {} }, 300)
    opts.onEnd(text.trim())
  }
  const idle = opts.idleMs ? setTimeout(() => { if (!spoke) finish('') }, opts.idleMs) : undefined

  void (async () => {
    try {
      sock = await dg.listen.v2.connect({
        model: 'flux-general-en',
        encoding: 'linear16',
        sample_rate: 16000,
        // hands-free answers get more patience: "Yes please. And draft a reply that…" is one turn
        eot_threshold: opts.idleMs ? 0.85 : 0.75,
        eot_timeout_ms: opts.idleMs ? 3500 : 2500,
        keyterm: opts.keyterms.slice(0, 40),
        // keep the user's voice out of Deepgram's model-improvement programme: kept only while it's transcribed
        mip_opt_out: true,
        reconnectAttempts: 0,
      })
      sock.on('message', m => {
        if (m.type !== 'TurnInfo') return
        if (m.event === 'StartOfTurn') spoke = true
        if (m.transcript && m.transcript !== last) { last = m.transcript; spoke = true; opts.onPartial(all()) }
        if (m.event === 'EndOfTurn') {
          if (m.transcript) last = m.transcript
          if (opts.hold && !ended) { said = all(); last = ''; return } // still holding: keep listening
          finish(all())
        }
      })
      sock.on('error', e => log.warn({ err: e.message }, 'flux listen error'))
      sock.on('close', () => finish(all()))
      sock.connect()
      await sock.waitForOpen()
      ready = true
      for (const b of early.splice(0)) sock.sendMedia(b)
      if (ended) sock.sendForceEndTurn({ type: 'ForceEndTurn' })
    } catch (err) {
      log.warn({ err }, 'flux listen failed')
      finish(all())
    }
  })()

  return {
    send(pcm) {
      if (done) return
      if (ready) sock!.sendMedia(pcm)
      else early.push(pcm)
    },
    end() {
      if (done || ended) return
      ended = true
      if (ready) sock!.sendForceEndTurn({ type: 'ForceEndTurn' })
      // a forced end that Flux never answers (silence, dropped socket) still resolves
      // (Flux sends nothing back when the last sentence was already closed during the hold)
      // a short utterance may have no partial yet: wait for Flux's answer to the forced end
      endTimer = setTimeout(() => finish(all()), last || !said ? 2500 : 400)
    },
    close() { done = true; clearTimeout(idle); clearTimeout(endTimer); try { sock?.close() } catch {} },
  }
}

export interface Speech {
  /** Queue a sentence (whole sentences give natural prosody). */
  speak(text: string): void
  /** End of the reply: speak whatever is buffered. */
  flush(): void
  /** Barge-in: stop now. Resolves with what the user actually heard, if known. */
  interrupt(): Promise<string | undefined>
  close(): void
}

/**
 * Opened while the user is still talking so the handshake is off the critical
 * path; first audio lands ~0.3 s after the first sentence.
 */
export function openSpeech(opts: { voice: string; onAudio: (pcm: Buffer) => void }): Speech {
  let sock: Awaited<ReturnType<typeof dg.speak.v2.connect>> | null = null
  const pending: (() => void)[] = []
  let closed = false
  let onInterrupted: ((spoken?: string) => void) | null = null
  let audio = Promise.resolve() // Blob → bytes is async; keep chunk order

  const run = (f: () => void) => {
    if (closed) return
    if (sock && sock.readyState === 1) f()
    else pending.push(f)
  }

  void (async () => {
    try {
      sock = await dg.speak.v2.connect({ model: opts.voice, encoding: 'linear16', sample_rate: '24000', mip_opt_out: true, reconnectAttempts: 0 })
      sock.on('message', (m: unknown) => {
        if (m instanceof Blob) {
          audio = audio.then(async () => { const b = Buffer.from(await m.arrayBuffer()); if (!closed) opts.onAudio(b) })
          return
        }
        const msg = m as { type?: string; text_spoken?: string }
        if (msg.type === 'SpeechInterrupted') { onInterrupted?.(msg.text_spoken); onInterrupted = null }
      })
      sock.on('error', e => log.warn({ err: e.message }, 'flux speak error'))
      sock.connect()
      await sock.waitForOpen()
      for (const f of pending.splice(0)) f()
    } catch (err) {
      log.warn({ err }, 'flux speak failed')
    }
  })()

  return {
    speak(text) { if (text.trim()) run(() => sock!.sendSpeak({ type: 'Speak', text: text.endsWith(' ') ? text : text + ' ' })) },
    flush() { run(() => sock!.sendFlush({ type: 'Flush' })) },
    interrupt() {
      if (closed || !sock || sock.readyState !== 1) { closed = true; pending.length = 0; return Promise.resolve(undefined) }
      const heard = new Promise<string | undefined>(r => { onInterrupted = r; setTimeout(() => r(undefined), 800) })
      try { sock.sendInterrupt({ type: 'Interrupt' }) } catch {}
      closed = true // drop any audio still in flight
      void heard.finally(() => { try { sock?.close() } catch {} })
      return heard
    },
    close() {
      if (closed) return
      run(() => { try { sock!.sendClose({ type: 'Close' }) } catch {} })
      // let the last sentence finish arriving before dropping the socket
      setTimeout(() => { closed = true; try { sock?.close() } catch {} }, 6000)
    },
  }
}
