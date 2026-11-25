import { getSettings } from '../settings.ts'
import { sql } from '../db.ts'
import { structured } from './llm.ts'
import { threadText } from '../google/gmail.ts'
import { log } from '../log.ts'
import { z } from 'zod'

export type ThreadStatus = 'TO_REPLY' | 'AWAITING_THEM' | 'FYI' | 'DONE'
export type Intent = 'reply' | 'schedule' | 'rsvp' | 'access' | 'comment' | 'travel' | 'none'

const SYSTEM = `You are the triage brain of Wikshi, an AI chief of staff. You read one email thread from the perspective of the user (the mailbox owner) and decide what it needs from them.

How to read a thread:
- Read every message, not only the last. An unanswered question or request stays open even if later messages are just informational.
- If someone else promised to do or send something and hasn't yet, the thread is AWAITING_THEM.
- If the user promised a deliverable or answer and hasn't sent it, the thread is TO_REPLY.
- In threads with several people, only consider what the user owes or is owed.
- If a request was fulfilled and nothing is pending for the user, it's DONE. A clarifying question doesn't cancel an open commitment.
- If the user's latest message takes ownership ("I'll handle it") with no later deliverable promised, it's DONE.
- Newsletters, receipts, automated notifications and announcements are FYI.

intent: what the user's next step is about: reply (answer/send something), schedule (find a meeting time), rsvp (respond to an invite), access (file access request), comment (doc comment assigned), travel (itinerary/logistics), none.
urgency 0..1: deadlines, explicit time pressure, seniority of the sender, how long they've waited.
blocking: true if someone is waiting on the user to proceed.
summary: ≤ 14 words, plain, for the lens.
ask: the core question or request addressed to the user, quoted or tightly paraphrased, ≤ 12 words. Empty if none.
promises: explicit commitments with an owner ("me" = the user). due as ISO date if stated, else null.`

export const Analysis = z.object({
  status: z.enum(['TO_REPLY', 'AWAITING_THEM', 'FYI', 'DONE']),
  intent: z.enum(['reply', 'schedule', 'rsvp', 'access', 'comment', 'travel', 'none']),
  urgency: z.number().describe('0..1'),
  blocking: z.boolean(),
  summary: z.string(),
  ask: z.string(),
  promises: z.array(z.object({
    owner: z.enum(['me', 'them']),
    who: z.string().describe('email of the other party'),
    what: z.string(),
    due: z.string().nullable().describe('ISO date or null'),
  })),
})

export async function analyzeThread(threadRowId: string) {
  const [t] = await sql<{ id: string; userId: string; gmailThreadId: string; email: string; name: string | null }[]>`
    select t.id, t.user_id, t.gmail_thread_id, u.email, u.name
    from threads t join users u on u.id = t.user_id where t.id = ${threadRowId}`
  if (!t) return null
  const text = await threadText(t.userId, t.gmailThreadId)
  const a = await structured({
    userId: t.userId,
    model: 'fast',
    system: SYSTEM,
    input: `The user is ${t.name ?? ''} <${t.email}>. Today is ${new Date().toISOString().slice(0, 10)}.\n\n<thread>\n${text}\n</thread>`,
    schema: Analysis,
    maxTokens: 4000,
  })
  await saveAnalysis(t.id, a)
  return { ...a, text }
}

export type AnalysisT = z.infer<typeof Analysis>

/** Records a triage decision (from the fixed pipeline or the Wikshi agent) and the promises in it. */
export async function saveAnalysis(threadRowId: string, a: AnalysisT) {
  const [t] = await sql<{ id: string; userId: string; gmailThreadId: string }[]>`
    select id, user_id, gmail_thread_id from threads where id = ${threadRowId}`
  if (!t) return false
  await sql`update threads set status = ${a.status}, intent = ${a.intent}, summary = ${a.summary}, analyzed_at = now() where id = ${t.id}`
  // one open promise per (thread, direction, person): a re-read of the same
  // thread rewords it, it doesn't add another
  const capture = (await getSettings(t.userId)).capturePromises
  for (const p of capture ? a.promises : []) {
    const who = p.who.toLowerCase()
    const due = p.due ? new Date(p.due) : null
    const updated = await sql`update commitments set what = ${p.what}, due_at = coalesce(${due}, due_at), updated_at = now()
      where user_id = ${t.userId} and source_ref = ${t.gmailThreadId} and owner = ${p.owner} and person_email = ${who} and status = 'open'
      returning id`
    if (!updated.length) await sql`insert into commitments (user_id, owner, person_email, what, due_at, source, source_ref)
      values (${t.userId}, ${p.owner}, ${who}, ${p.what}, ${due}, 'gmail', ${t.gmailThreadId})`
  }
  log.info({ thread: t.id, status: a.status, intent: a.intent }, 'thread analyzed')
  return true
}
