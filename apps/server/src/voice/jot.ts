import { sql } from '../db.ts'
import { send, type Conn } from '../ws/hub.ts'
import { log } from '../log.ts'

// Jots: capture during a meeting without recording anyone. In a meeting, holding the glasses and
// saying a few words ("Oliver owns pricing", "decision: launch on the 15th") keeps them for the
// follow-up, silently: no spoken reply, a one-line tick on the lens. After the call, the
// follow-up pack turns each jot into a task or a line of the recap. Granola's lesson: your own
// few notes beat a transcript; and only the wearer's voice is ever heard.

const COMMAND = /^(what|when|where|who|whose|how|why|is|am|are|was|do|does|did|can|could|should|will|would|send|reply|email|write|tell|ask|move|book|schedule|reschedule|cancel|remind|open|show|read|undo|go|accept|decline|make|add|create|find|mark|save|file|share|put|attach|draft|not now|skip|snooze|stop|wait|remember|forget|yes|no|okay|ok|sure|hey|thanks|thank you|follow up with|i'?m running|running late)\b/i
const JOT = /^(note|jot|decision|decided|action|action item|todo|to do|takeaway|next step)s?\b[:,]?\s*/i

// A request, even mid-meeting, never becomes a jot: it names the wearer's own things or an app
const ASKS = /^(set|search|log|start|report|change|update|archive|delete|call|text|message|look|check|give|invite|turn|mute|plan|prepare|summari[sz]e|help|please|let'?s|in|on|from|for|at|the|that|this|my|i|i'?d|i'?ll|can you|could you|take|put|add|remove|move|push|make|forward|reply|send|email|share|unshare|cancel|decline|accept|star|snooze|unsubscribe|book|schedule|find|show|open|read|tell|ask|what|who|when|where|why|how|is|are|do|does|did|copy|rename|file|save|mark|create|draft|block|hold|clear|skip|undo|stop|go)\b/i
const MINE = /\b(my|me|mine|i'?ll|i will|i need|i want|for me|us)\b/i
const APPS = /\b(e-?mail|mail|inbox|gmail|sheet|spreadsheet|doc|document|deck|slides?|drive|notion|calendar|invite|task|to-?do list|reminder|card|lens|brief|page|contacts?|pdf|attachment)s?\b/i

/** Is this utterance a jot? (only asked while a meeting is running) A few words of note, like
 *  "Claire reviews pricing" or "decision: launch on the 15th". Anything that asks for something goes to Wikshi. */
export function isJot(text: string) {
  const t = text.trim()
  if (JOT.test(t)) return true
  if (t.endsWith('?') || COMMAND.test(t) || ASKS.test(t) || MINE.test(t) || APPS.test(t)) return false
  return t.split(/\s+/).length <= 12
}

/** The meeting running now with its Calendar id, if any. */
async function runningMeeting(userId: string) {
  const [e] = await sql<{ gcalEventId: string; title: string | null }[]>`
    select gcal_event_id, title from events where user_id = ${userId} and status is distinct from 'cancelled'
      and coalesce(my_response, 'accepted') <> 'declined' and start_at <= now() and end_at > now()
      and end_at - start_at < interval '8 hours' order by start_at desc limit 1`
  return e ?? null
}

/** If the user is in a meeting and this is a jot: keep it, tick the lens, and return true. */
export async function maybeJot(conn: Conn, text: string): Promise<boolean> {
  const userId = conn.userId!
  if (!isJot(text)) return false
  const m = await runningMeeting(userId)
  if (!m) return false
  const clean = text.trim().replace(JOT, '').replace(/^\w/, c => c.toUpperCase())
  await sql`insert into jots (user_id, gcal_event_id, event_title, text) values (${userId}, ${m.gcalEventId}, ${m.title}, ${clean})`
  const [n] = await sql<{ n: number }[]>`select count(*)::int as n from jots where user_id = ${userId} and gcal_event_id = ${m.gcalEventId}`
  log.info({ userId, meeting: m.title, n: n?.n }, 'jot kept')
  send(conn, { t: 'listen.final', text })
  // quiet in the room: no voice, one line, then back to where they were
  send(conn, { t: 'answer.start', question: text, mode: 'toast' })
  send(conn, { t: 'answer.delta', text: `noted for after ${m.title ?? 'the meeting'} · ${n?.n ?? 1} jot${n?.n === 1 ? '' : 's'}` })
  send(conn, { t: 'answer.end' })
  send(conn, { t: 'avatar', state: 'nod' })
  return true
}
