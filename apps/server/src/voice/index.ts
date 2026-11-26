import { onClientMessage, send, type Conn } from '../ws/hub.ts'
import { sql } from '../db.ts'
import { listenTurn, openSpeech, type Turn as Listening, type Speech } from './deepgram.ts'
import { handleUtterance, noteHeard, warm } from './agent.ts'
import { notePartial } from './prefetch.ts'
import { maybeJot } from './jot.ts'
import { onDeviceReady } from '../ws/hub.ts'
import { GALLERY } from '@wikshi/shared'
import { log } from '../log.ts'
import { aiLeft, sttLeft } from '../agent/limits.ts'
import { getSettings, onSettingsChange } from '../settings.ts'
import { connectionsOf } from '../ws/hub.ts'

// One voice session per device, modelled on how people actually talk:
// - hold-to-talk: release ends the turn (Flux ForceEndTurn), no guessing.
// - hands-free follow-up: when Wikshi ends on a question the mic reopens and
//   Flux decides when you've finished, from words and prosody, not a timer.
// - barge-in: talking over Wikshi stops its voice mid-sentence (Flux TTS
//   Interrupt) and cancels the turn in flight; memory keeps what you heard.
// - memory: the device's Wikshi session remembers the conversation, so
//   "no, the other one" works; a cut-off reply is noted as what was heard.

interface Session {
  listening?: Listening
  seconds: number
  abort?: AbortController
  speech?: Speech
  /** Bumped on every interruption; audio from an older turn is dropped. */
  epoch: number
  voiceOut: boolean
  keyterms: { at: number; terms: string[] }
  /** the user's time zone, for what the prefetch reads */
  tz: string
}
const sessions = new Map<string, Session>()
const sessionOf = (deviceId: string) => {
  let s = sessions.get(deviceId)
  if (!s) sessions.set(deviceId, (s = { seconds: 0, epoch: 0, voiceOut: false, keyterms: { at: 0, terms: ['Wikshi'] }, tz: 'UTC' }))
  return s
}

const VOICE = process.env.TTS_VOICE ?? 'flux-alexis-en'
const userVoice = new Map<string, { voice: string; listenMs: number; bargeIn: boolean; terms: string[] }>()
async function voicePrefs(userId: string) {
  const s = await getSettings(userId)
  const v = { voice: s.ttsVoice || VOICE, listenMs: s.listenSeconds * 1000, bargeIn: s.bargeIn, terms: s.keyterms }
  userVoice.set(userId, v)
  return v
}
onSettingsChange(userId => { userVoice.delete(userId); const st = sessions; for (const c of connectionsOf(userId)) { const x = st.get(c.deviceId); if (x) x.keyterms.at = 0 } })

/** Contact and avatar names bias recognition; refreshed in the background so a press never waits on the DB. */
function refreshKeyterms(userId: string, s: Session) {
  if (Date.now() - s.keyterms.at < 10 * 60_000) return
  s.keyterms.at = Date.now()
  // the people in their mail and on their calendar this week: names are what speech recognition gets wrong most
  void sql<{ name: string }[]>`
    (select name from people where user_id = ${userId} and name is not null order by last_contact_at desc nulls last limit 30)
    union
    (select distinct a->>'name' as name from events e, jsonb_array_elements(e.attendees) a
      where e.user_id = ${userId} and e.start_at between now() - interval '1 day' and now() + interval '7 days' and a->>'name' is not null limit 30)`
    .then(async people => {
      const names = people.flatMap(p => p.name.split(/\s+/)).filter(w => w.length > 2)
      const own = (await voicePrefs(userId)).terms // "names to recognise" from settings come first
      s.keyterms.terms = [...new Set(['Wikshi', ...own, ...GALLERY.map(g => g.name), ...names])]
    })
}

/** Stops whatever Wikshi is saying or doing for this device. */
function interrupt(conn: Conn, s: Session) {
  s.epoch++
  s.abort?.abort()
  s.abort = undefined
  const speech = s.speech
  s.speech = undefined
  send(conn, { t: 'speak.stop' })
  if (speech) void speech.interrupt().then(heard => { if (heard) noteHeard(conn, heard) })
}

/** Opens TTS while the user is still talking: the handshake is the slow part. */
function warmSpeech(conn: Conn, s: Session) {
  if (!s.voiceOut || s.speech) return
  const epoch = s.epoch
  s.speech = openSpeech({
    voice: (conn.userId && userVoice.get(conn.userId)?.voice) || VOICE,
    onAudio: pcm => { if (s.epoch === epoch) send(conn, { t: 'speak.chunk', pcm: pcm.toString('base64') }) },
  })
}

async function run(conn: Conn, s: Session, text: string) {
  if (!text.trim()) {
    send(conn, { t: 'listen.final', text: '' })
    send(conn, { t: 'avatar', state: 'idle' })
    return
  }
  if (s.abort) interrupt(conn, s) // a new turn always wins over one still running
  if ((await aiLeft(conn.userId!)) <= 0) {
    send(conn, { t: 'listen.final', text })
    send(conn, { t: 'answer.start', question: text, mode: 'screen' })
    send(conn, { t: 'answer.delta', text: "You've used today's AI allowance. It resets tomorrow; your cards still work with taps." })
    send(conn, { t: 'answer.end' })
    return
  }
  // in a meeting, a few words are a jot for the follow-up: kept quietly, no agent, no voice
  if (await maybeJot(conn, text).catch(() => false)) return
  const abort = (s.abort = new AbortController())
  warmSpeech(conn, s)
  const speech = s.speech
  send(conn, { t: 'listen.final', text })
  try {
    await handleUtterance(conn, text, {
      signal: abort.signal,
      speak: speech ? sentence => speech.speak(sentence) : undefined,
    })
  } finally {
    if (s.abort === abort) s.abort = undefined
    if (speech && s.speech === speech) { speech.flush(); speech.close(); s.speech = undefined }
  }
}

async function bill(userId: string, seconds: number) {
  await sql`insert into budget (user_id, day, stt_seconds) values (${userId}, current_date, ${Math.ceil(seconds)})
    on conflict (user_id, day) do update set stt_seconds = budget.stt_seconds + excluded.stt_seconds`
}

// the agent session takes a few seconds to start: start it as soon as the glasses connect
onDeviceReady(conn => { if (conn.userId) { warm(conn); void pushPrefs(conn.userId) } })

/** Lens and voice preferences (settings) go to the glasses now, and again whenever they change. */
async function pushPrefs(userId: string) {
  const s = await getSettings(userId)
  for (const c of connectionsOf(userId)) {
    const vs = sessions.get(c.deviceId)
    if (vs && !s.voiceOut) vs.voiceOut = false
    send(c, { t: 'prefs', prefs: { animation: s.animation, transitions: s.transitions, pageSeconds: 6, textSize: s.textSize, handsFree: s.handsFree, voiceOut: s.voiceOut } })
  }
}
onSettingsChange(userId => pushPrefs(userId))

/** Dev/test entry: run a typed utterance as if spoken on this device. */
export const sayAs = (conn: Conn, text: string) => run(conn, sessionOf(conn.deviceId), text)

onClientMessage(async (conn, msg) => {
  if (!conn.userId) return
  const userId = conn.userId
  const s = sessionOf(conn.deviceId)
  refreshKeyterms(userId, s)
  if (msg.t === 'voice.out') { s.voiceOut = msg.enabled && (await getSettings(userId)).voiceOut; return }
  if (msg.t === 'voice.text') return void (await run(conn, s, msg.text.slice(0, 500)))

  if (msg.t === 'audio.start') {
    if ((await sttLeft(userId)) <= 0) { send(conn, { t: 'toast', text: 'voice limit today' }); send(conn, { t: 'listen.final', text: '' }); return }
    warm(conn)
    void sql<{ tz: string }[]>`select tz from users where id = ${userId}`.then(r => { s.tz = r[0]?.tz ?? 'UTC' }).catch(() => {})
    const prefs = userVoice.get(userId) ?? await voicePrefs(userId)
    // barge-in: talking over Wikshi stops it (unless the user turned that off: then a press while it talks waits)
    if (prefs.bargeIn || !s.speech) interrupt(conn, s)
    s.listening?.close()
    s.seconds = 0
    const mode = msg.mode ?? 'hold'
    const listening: Listening = listenTurn({
      keyterms: s.keyterms.terms,
      idleMs: mode === 'open' ? prefs.listenMs : undefined,
      hold: mode === 'hold',
      onPartial: text => { send(conn, { t: 'listen.partial', text }); notePartial(userId, text, s.tz) },
      onEnd: text => {
        if (s.listening === listening) s.listening = undefined
        if (mode === 'open') send(conn, { t: 'listen.close', heard: !!text })
        void bill(userId, s.seconds)
        log.info({ seconds: s.seconds.toFixed(1), chars: text.length, mode }, 'utterance')
        void run(conn, s, text)
      },
    })
    s.listening = listening
    warmSpeech(conn, s)
    send(conn, { t: 'avatar', state: 'listen' })
    return
  }
  if (msg.t === 'audio.chunk') {
    if (!s.listening) return
    const pcm = Buffer.from(msg.pcm, 'base64')
    s.seconds += pcm.length / 32000
    if (s.seconds > 30) return // hard cap per utterance
    s.listening.send(pcm)
    return
  }
  if (msg.t === 'audio.end') { s.listening?.end(); return } // release: Flux closes the turn now
  if (msg.t === 'audio.cancel') {
    const l = s.listening
    s.listening = undefined
    l?.close()
    interrupt(conn, s)
    send(conn, { t: 'avatar', state: 'idle' })
  }
})
