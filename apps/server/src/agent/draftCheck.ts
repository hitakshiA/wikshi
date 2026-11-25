import { z } from 'zod'
import { structured } from './llm.ts'
import { log } from '../log.ts'

// Check, then fix: a draft is read against a short list of yes/no rules before it reaches the lens.
// Small models write good first drafts but are poor at open-ended self-critique, so the critique is
// grounded: plain code checks what code can (greeting, filler, length, a time that has passed), a
// fast model answers each remaining rule with pass/fail and the words at fault, and one revision
// fixes only what failed and must say what it changed. Haiku makes this cheap enough to run on
// every draft.

/** The rules, short enough to give the drafter, the checker and the reviser the same list. */
export const RUBRIC = [
  ['greet', 'Greets the person it is sent to by their first name (never the user), or no greeting if the user\'s past emails use none.'],
  ['first', 'The first sentence after the greeting answers what they asked, or says plainly when the user will answer.'],
  ['facts', 'Every fact, number, date, name, link and file in it is in the thread or the input. Nothing invented.'],
  ['choice', 'The main text makes no choice for the user (A or B, yes or no, a date) unless the user already made it in the thread. An alternative labelled by an option (e.g. "A5", "yes", "decline") is meant to state that option: that is not a fail.'],
  ['sides', 'Keeps straight who is waiting on whom and who owes what.'],
  ['time', 'Every day and time it names is still ahead of "Now" and is the same day the sender meant.'],
  ['natural', 'Reads as a person would say it out loud: plain words, no filler ("hope you are well", "just checking in", "touching base", "don\'t hesitate", "I wanted to reach out"), no salesy enthusiasm, no stiff or garbled phrasing.'],
  ['short', 'Short: usually 1 to 3 sentences, never more than 70 words.'],
  ['voice', 'Greeting, sign-off and tone match the user\'s past emails and settings; signs off with the user\'s name only.'],
] as const

export const RUBRIC_TEXT = RUBRIC.map(([id, rule]) => `- ${id}: ${rule}`).join('\n')

const FILLER = /\b(hope (this|you|your)[^.!?]{0,30}(well|good|great)|just (checking|touching|following|circling|wanted)|touching base|circling back|(please )?(do not|don'?t) hesitate|i wanted to (reach out|follow up|touch base|let you know)|thank you for reaching out|i hope this (email|message|note) finds)/i

/** What plain code can catch: wrong greeting, filler, length, a time in the past. */
export function lint(text: string, ctx: { toFirst: string; userFirst: string; pastTimes: string[] }) {
  const out: { rule: string; problem: string }[] = []
  const greeting = text.trim().split(/[,\n]/)[0] ?? ''
  if (ctx.userFirst && new RegExp(`^(hi|hey|hello|dear)\\s+${ctx.userFirst}\\b`, 'i').test(greeting) && ctx.userFirst.toLowerCase() !== ctx.toFirst.toLowerCase())
    out.push({ rule: 'greet', problem: `greets the user ("${greeting}") instead of ${ctx.toFirst}` })
  const filler = text.match(FILLER)
  if (filler) out.push({ rule: 'natural', problem: `filler phrase "${filler[0]}"` })
  const words = text.trim().split(/\s+/).length
  if (words > 70) out.push({ rule: 'short', problem: `${words} words; keep it under 70` })
  for (const t of ctx.pastTimes) out.push({ rule: 'time', problem: `promises ${t}, which has already passed; name a time still ahead or say when instead` })
  return out
}

const Check = z.object({
  fails: z.array(z.object({
    where: z.string().describe('"main" or the label of the alternative'),
    rule: z.string().describe('the rule id'),
    words: z.string().describe('the exact words at fault, quoted from that text'),
    fix: z.string().describe('what to change, in a few words'),
  })).describe('only rules a text clearly breaks; [] when every text passes'),
})

/** The fast checker: each rule pass/fail per text, keeping only fails that quote real words. */
async function judge(userId: string, input: string, texts: { where: string; text: string }[]) {
  const judged = await structured({
    userId, model: 'fast', effort: 'low', maxTokens: 1500,
    system: `You check email drafts before a busy person approves them with one tap on smart glasses. For each text, test every rule below. Fail a rule only when you can quote the exact words that break it; when in doubt, pass. Do not rewrite anything.\n\nRules:\n${RUBRIC_TEXT}`,
    input: `${input}\n\n<texts>\n${texts.map(t => `<text where="${t.where}">\n${t.text}\n</text>`).join('\n')}\n</texts>`,
    schema: Check,
  }).catch(err => { log.warn({ err: String(err) }, 'draft check failed'); return { fails: [] } })
  // the checker must point at real words; a fail it can't quote is a guess
  return judged.fails.filter(f => RUBRIC.some(([id]) => id === f.rule) && f.words && texts.some(t => t.where === f.where && t.text.toLowerCase().includes(f.words.toLowerCase().slice(0, 40))))
}

export interface DraftLike { draft: string; alternatives: { label: string; text: string }[] }

/**
 * Checks a draft (and its alternatives) against RUBRIC and revises once if anything fails.
 * `input` is the same input the drafter saw (thread, Now, recipient, past emails) so both
 * steps judge against the same facts. Returns the draft to use and what was fixed.
 */
export async function checkAndRevise<D extends DraftLike>(opts: {
  userId: string
  system: string
  input: string
  draft: D
  schema: z.ZodType<D>
  toFirst: string
  userFirst: string
  /** times the main draft promises that have already passed, e.g. "today 16:00" */
  pastTimes?: string[]
}): Promise<{ draft: D; fixed: string[] }> {
  const texts = [{ where: 'main', text: opts.draft.draft }, ...opts.draft.alternatives.map(a => ({ where: a.label, text: a.text }))]
  const coded = texts.flatMap(t => lint(t.text, { toFirst: opts.toFirst, userFirst: opts.userFirst, pastTimes: t.where === 'main' ? opts.pastTimes ?? [] : [] }).map(p => ({ where: t.where, rule: p.rule, words: '', fix: p.problem })))
  const llmFails = await judge(opts.userId, opts.input, texts)
  const fails = [...coded, ...llmFails]
  if (!fails.length) return { draft: opts.draft, fixed: [] }

  const Revised = z.object({ result: opts.schema, changes: z.array(z.string()).describe('one line per fix: what you changed and why') })
  try {
    const r = await structured({
      userId: opts.userId, effort: 'medium', maxTokens: 6000,
      system: `${opts.system}\n\nYou are revising your own draft. Fix exactly the problems listed, keep everything else as it was (same meaning, same labels, same fields), and list each change.\nRules every text must pass:\n${RUBRIC_TEXT}`,
      input: `${opts.input}\n\n<your_draft>\n${JSON.stringify(opts.draft)}\n</your_draft>\n\n<problems>\n${fails.map(f => `- [${f.where}] ${f.rule}: ${f.words ? `"${f.words}" ` : ''}${f.fix}`).join('\n')}\n</problems>`,
      schema: Revised,
    })
    const revised = r.result as D
    // keep the revision only if it fixed what code can see and broke nothing new
    const before = texts.flatMap(t => lint(t.text, { toFirst: opts.toFirst, userFirst: opts.userFirst, pastTimes: [] })).length
    const after = [revised.draft, ...revised.alternatives.map(a => a.text)].flatMap(t => lint(t, { toFirst: opts.toFirst, userFirst: opts.userFirst, pastTimes: [] })).length
    if (!revised.draft?.trim() || after > before) return { draft: opts.draft, fixed: [] }
    // a fix must not make things worse where it matters most: check the revision again, and keep
    // the first draft if the revision now invents a fact, picks for the user or mixes up who owes whom
    const grave = new Set(['facts', 'choice', 'sides'])
    const was = new Set(llmFails.filter(f => grave.has(f.rule)).map(f => `${f.where}:${f.rule}`))
    const now = await judge(opts.userId, opts.input, [{ where: 'main', text: revised.draft }, ...revised.alternatives.map(a => ({ where: a.label, text: a.text }))])
    const worse = now.filter(f => grave.has(f.rule) && !was.has(`${f.where}:${f.rule}`))
    if (worse.length) {
      log.info({ worse: worse.map(f => `${f.where}:${f.rule} "${f.words}"`) }, 'draft revision rejected')
      return { draft: opts.draft, fixed: [] }
    }
    log.info({ fails: fails.map(f => `${f.where}:${f.rule}`), changes: r.changes }, 'draft revised')
    return { draft: revised, fixed: r.changes }
  } catch (err) {
    log.warn({ err: String(err) }, 'draft revision failed')
    return { draft: opts.draft, fixed: [] }
  }
}
