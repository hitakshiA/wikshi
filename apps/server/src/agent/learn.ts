import { z } from 'zod'
import { sql } from '../db.ts'
import { structured } from './llm.ts'
import { log } from '../log.ts'

// Learning your voice from edits (plan C20). When you change a draft before
// sending it, or pick the shorter/warmer version, Wikshi keeps a short note on
// how you write (to that person, or to everyone) and the reply writer reads
// those notes next time. Invisible on the lens; drafts just get closer.

const MAX_PER_SCOPE = 6

async function remember(userId: string, scope: { type: 'person' | 'global'; value: string | null }, text: string, cardId: string) {
  const [dup] = await sql`select 1 from memories where user_id = ${userId} and scope_type = ${scope.type}
    and scope_value is not distinct from ${scope.value} and kind = 'tone' and lower(text) = lower(${text})`
  if (dup) return
  await sql`insert into memories (user_id, scope_type, scope_value, kind, text, source_card_id)
    values (${userId}, ${scope.type}, ${scope.value}, 'tone', ${text}, ${cardId})`
  // keep the newest few per scope
  await sql`delete from memories where id in (
    select id from memories where user_id = ${userId} and scope_type = ${scope.type} and scope_value is not distinct from ${scope.value} and kind = 'tone'
    order by created_at desc offset ${MAX_PER_SCOPE})`
}

const Lessons = z.object({
  lessons: z.array(z.object({
    text: z.string().describe('one short instruction for future drafts, written as an imperative to the drafter (the user reads it as "what Wikshi learned"), e.g. "Open with \'Hi Maya,\' not \'Hey\'" or "Keep it to two sentences". Never "the user…"'),
    everyone: z.boolean().describe('true if this is how the user writes to anyone, false if it is about this person'),
  })).describe('0 to 2 lessons; [] if the edit was only about facts'),
})

/** The user rewrote the draft and sent their version. */
export async function learnFromEdit(userId: string, personEmail: string | undefined, original: string, sent: string, cardId: string) {
  if (!original.trim() || original.trim() === sent.trim()) return
  try {
    const r = await structured({
      userId, model: 'fast', effort: 'low', maxTokens: 800,
      system: 'You compare an email draft an assistant wrote with what the user actually sent, and extract what it teaches about how the user writes (tone, length, greetings, sign-offs, wording habits). Ignore changes that are only about facts or content. At most two short, reusable lessons.',
      input: `<draft>\n${original}\n</draft>\n<sent>\n${sent}\n</sent>`,
      schema: Lessons,
    })
    for (const l of r.lessons.slice(0, 2)) {
      await remember(userId, l.everyone || !personEmail ? { type: 'global', value: null } : { type: 'person', value: personEmail.toLowerCase() }, l.text, cardId)
    }
    if (r.lessons.length) log.info({ n: r.lessons.length, person: personEmail }, 'learned from an edit')
  } catch (err) {
    log.warn({ err }, 'learning from edit failed')
  }
}

/** The user picked a style variant ("shorter", "warmer") over the main draft. */
export async function learnFromChoice(userId: string, personEmail: string | undefined, label: string, cardId: string) {
  if (!personEmail || !/^(shorter|warmer|more formal|more casual)$/i.test(label)) return
  await remember(userId, { type: 'person', value: personEmail.toLowerCase() }, `Prefers the ${label.toLowerCase()} version`, cardId)
}

/** What the writer should know about how the user writes to this person. */
export async function styleNotes(userId: string, personEmails: string[]) {
  const rows = await sql<{ text: string; scopeType: string }[]>`
    select text, scope_type from memories where user_id = ${userId} and kind = 'tone'
      and (scope_type = 'global' or (scope_type = 'person' and scope_value = any(${personEmails.map(e => e.toLowerCase())})))
    order by scope_type desc, created_at desc limit 8`
  return rows.map(r => `- ${r.text}${r.scopeType === 'person' ? ' (with this person)' : ''}`).join('\n')
}
