import { sql } from '../db.ts'
import { inConversation } from '../agent/origin.ts'
import { send, type Conn } from '../ws/hub.ts'
import { lastTouched, screenActions } from '../cards.ts'
import { fmtSlot } from '../google/calendar.ts'
import { briefing, openSession, MODELS, SCREEN_TOOLS, type Session } from '../agent/wikshi.ts'
import { log } from '../log.ts'
import { MAX_LIVE_SESSIONS } from '../agent/limits.ts'
import { peopleBlock } from './prefetch.ts'

// Talking to Wikshi: one warm Agent SDK session per device, opened when the
// glasses connect so the first question doesn't pay the start-up. Whatever
// the user says, on any screen, becomes a message in that session with what's
// on the lens; the reply streams back to the glasses (and the voice) as it's
// written. The session remembers the conversation itself.

const STATUS: Record<string, string> = {
  search_email: 'checking your mail…',
  read_thread: 'reading the thread…',
  calendar_events: 'checking your calendar…',
  find_free_time: 'finding free time…',
  edit_draft: 'rewriting…',
  prepare_reply_card: 'drafting a reply…',
  prepare_schedule_card: 'finding times that work…',
  'notion-search': 'checking Notion…',
  'notion-fetch': 'reading Notion…',
  'notion-create-pages': 'writing to Notion…',
  'notion-update-page': 'updating Notion…',
  search_drive: 'looking in Drive…',
  read_file: 'reading the doc…',
  create_task: 'adding the task…',
  read_attachment: 'reading the attachment…',
  what_changed: 'checking what changed…',
  read_sheet: 'reading the sheet…',
  find_contact: 'looking them up…',
}

interface Live { session: Promise<Session>; briefed: string; note?: string; lastTurn?: Date }
const live = new Map<string, Live>()
const IDLE_MS = 15 * 60_000

/** Starts (or reuses) the device's Wikshi session. Call early: it takes ~3 s to start. */
export function warm(conn: Conn) {
  const have = live.get(conn.deviceId)
  if (have) return have
  // each session is a process: past the cap, the one idle longest makes room
  if (live.size >= MAX_LIVE_SESSIONS) void closeIdlest()
  const l: Live = { session: openSession(conn), briefed: '' }
  live.set(conn.deviceId, l)
  l.session.catch(err => { log.warn({ err }, 'agent session failed to start'); live.delete(conn.deviceId) })
  return l
}

// sessions nobody has talked to for a while are closed (each is a process)
setInterval(async () => {
  for (const [id, l] of live) {
    const s = await l.session.catch(() => null)
    if (!s || Date.now() - s.idleSince > IDLE_MS) { s?.close(); live.delete(id) }
  }
}, 60_000).unref()

async function closeIdlest() {
  let worst: [string, Session, number] | null = null
  for (const [id, l] of live) {
    const s = await l.session.catch(() => null)
    if (!s) { live.delete(id); continue }
    if (!worst || s.idleSince < worst[2]) worst = [id, s, s.idleSince]
  }
  if (worst) { worst[1].close(); live.delete(worst[0]) }
}

/** The barge-in left the user having heard only part of the reply: tell Wikshi next turn. */
export function noteHeard(conn: Conn, heard: string) {
  const l = live.get(conn.deviceId)
  if (l) l.note = `(Your last reply was cut off; the user only heard: "${heard}")`
}

export interface Voice {
  signal: AbortSignal
  /** Called with each finished sentence of the reply, for text-to-speech. */
  speak?: (sentence: string) => void
}

/** Handles one utterance end to end; streams the reply to the device. */
export function handleUtterance(conn: Conn, transcript: string, voice: Voice): Promise<{ answer: string; followUp: boolean }> {
  // everything this turn does was asked for by the wearer (see agent/origin.ts)
  return inConversation(() => utterance(conn, transcript, voice))
}

async function utterance(conn: Conn, transcript: string, voice: Voice): Promise<{ answer: string; followUp: boolean }> {
  const userId = conn.userId!
  const t0 = Date.now()
  const l = warm(conn)
  const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId}`
  const tz = u?.tz ?? 'UTC'
  // the briefing rides along only when it changed: the session already has the last one
  const [screen, brief, people] = await Promise.all([screenActions.context(conn), briefing(userId, tz), peopleBlock(userId, transcript, tz)])
  const freshBrief = brief !== l.briefed
  l.briefed = brief
  const note = l.note
  l.note = undefined
  // what the user approved or dismissed by tap since the last turn: the conversation can't see taps
  const since = l.lastTurn ?? new Date(Date.now() - 10 * 60e3)
  l.lastTurn = new Date()
  const settled = await sql<{ title: string; status: string }[]>`
    select payload->>'title' as title, status from cards where user_id = ${userId}
      and status in ('executed','failed','snoozed') and coalesce(decided_at, created_at) > ${since} order by decided_at desc nulls last limit 5`
  const done = settled.length ? `(Since your last reply, by tap: ${settled.map(c => `"${c.title}" ${c.status === 'executed' ? 'done' : c.status === 'failed' ? 'failed' : 'set aside'}`).join('; ')}. Don't call these waiting.)` : ''
  const content = [
    note,
    done,
    `<screen>\n${screen}\n</screen>`,
    freshBrief ? `<context>\n${brief}\n</context>` : '',
    people,
    `Now: ${new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'short', timeZone: tz }).format(new Date())} (${fmtSlot(new Date(), tz)})`,
    `The user said: "${transcript}"`,
  ].filter(Boolean).join('\n')

  send(conn, { t: 'avatar', state: 'think' })
  let actedOnScreen = false
  let started = false
  let answer = ''
  // sentence-at-a-time speech: TTS prosody needs whole sentences, and the first
  // one can play while the rest is still being written
  let pendingSpeech = ''
  const speakReady = (final: boolean) => {
    if (!voice.speak) return
    for (;;) {
      const m = /^(.*?[.!?…])(\s+)/s.exec(pendingSpeech)
      if (!m) break
      voice.speak(m[1]!)
      pendingSpeech = pendingSpeech.slice(m[0].length)
    }
    if (final && pendingSpeech.trim()) { voice.speak(pendingSpeech.trim()); pendingSpeech = '' }
  }
  const startAnswer = () => {
    if (started) return
    started = true
    send(conn, { t: 'answer.start', question: transcript, mode: actedOnScreen ? 'toast' : 'screen' })
  }

  let ok = false
  try {
    const session = await l.session
    ;({ ok } = await session.turn(content, {
      text: d => {
        startAnswer()
        answer += d
        pendingSpeech += d
        speakReady(false)
        send(conn, { t: 'answer.delta', text: d })
      },
      toolStart: name => {
        speakReady(true) // the heads-up, before the tool runs
        if (SCREEN_TOOLS.has(name)) actedOnScreen = true
        if (STATUS[name]) send(conn, { t: 'answer.status', text: STATUS[name]! })
      },
      narrationEnded: () => {
        // text before a tool call is a heads-up ("Checking your mail."), not the answer
        if (started) send(conn, { t: 'answer.reset' })
        started = false
        answer = ''
      },
    }, voice.signal))
  } catch (err) {
    log.error({ err }, 'voice turn failed')
  }
  if (voice.signal.aborted) {
    log.info({ ms: Date.now() - t0 }, 'voice turn interrupted')
    return { answer, followUp: false }
  }
  if (!ok && !answer) {
    answer = "Sorry, that didn't work. Try again?"
    startAnswer()
    send(conn, { t: 'answer.delta', text: answer })
    voice.speak?.(answer)
  }
  speakReady(true)
  // a card made in this turn ("I've queued the reply") goes on the lens, so what was said is what is seen
  const touched = lastTouched.get(userId)
  const cardNow = !actedOnScreen && !!touched && touched.at >= t0
  // ending on a question hands the turn back: the mic reopens without a press. Not when a card
  // just came up: the card is the question, and its ▶ action must stay what a tap does
  const followUp = !cardNow && /\?\s*$/.test(answer.trim())
  startAnswer()
  send(conn, { t: 'answer.end', followUp })
  log.info({ ms: Date.now() - t0, actedOnScreen, followUp, briefed: freshBrief, model: MODELS.talk }, 'voice turn')
  send(conn, { t: 'avatar', state: followUp || actedOnScreen ? 'needs' : 'idle' })
  if (cardNow) setTimeout(() => void screenActions.openQueue(conn, touched!.id).catch(() => {}), 600)
  await sql`insert into audit_log (user_id, actor, action, detail) values (${userId}, 'user', 'voice', ${sql.json({ transcript, answer } as never)})`
  return { answer, followUp }
}
