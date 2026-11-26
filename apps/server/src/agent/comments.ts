import type { Card, PlanStep } from '@wikshi/shared'
import { sql } from '../db.ts'
import { upsertCard } from '../cards.ts'
import { openComments, fileText } from '../google/drive.ts'
import { structured } from './llm.ts'
import { z } from 'zod'
import { log } from '../log.ts'

// Drive comments that want you (plan C10): a teammate mentions you in a doc.
// The card answers in the doc. Default: "on it" plus a Notion task so it
// isn't forgotten; swipe for "done" (reply and resolve).

export async function prepareCommentCards(userId: string) {
  const [u] = await sql<{ email: string; name: string | null }[]>`select email, name from users where id = ${userId}`
  if (!u) return
  const first = (u.name ?? u.email).split(/[\s@.]/)[0]!
  const comments = await openComments(userId, { email: u.email, first })
  for (const c of comments) {
    // already has a card (waiting, decided or set aside): don't draft it again every few minutes
    const [had] = await sql`select 1 from cards where user_id = ${userId} and dedupe_key like ${`comment:${c.commentId}%`} and status <> 'expired' limit 1`
    if (had) continue
    const ask = c.content.length > 120 ? c.content.slice(0, 117) + '…' : c.content
    // "Akash, can you fix the Q3 number before Monday? It should be…" → "Fix the Q3 number before Monday"
    const taskTitle = (c.content.split(/[?.!](\s|$)/)[0] ?? c.content)
      .replace(/^(hey|hi|hello)\b[\s,]*/i, '').replace(/^[A-Z][\w-]*,\s*/, '')
      .replace(/^(can|could|would) you( please)?\s+/i, '').replace(/^please\s+/i, '').trim().slice(0, 90)
    const onIt = "On it, I'll take care of this."
    const reply: PlanStep = { kind: 'drive.commentReply', fileId: c.fileId, commentId: c.commentId, text: onIt, resolve: false }
    const task: PlanStep = { kind: 'notion.createTask', title: taskTitle.charAt(0).toUpperCase() + taskTitle.slice(1), relationUrl: c.link }
    const done: PlanStep = { kind: 'drive.commentReply', fileId: c.fileId, commentId: c.commentId, text: 'Done.', resolve: true }
    // a question the file itself answers ("where did the hiring plan go?"): read it and draft the answer
    const answer = /\?/.test(c.content) ? await answerFromFile(userId, c).catch(() => null) : null
    const answerStep: PlanStep | null = answer ? { kind: 'drive.commentReply', fileId: c.fileId, commentId: c.commentId, text: answer.reply, resolve: false } : null
    const card: Omit<Card, 'id' | 'createdAt'> = {
      type: 'comment',
      priority: 60,
      risk: 'low',
      privacyLine: `${c.author.split(' ')[0]} asked on ${c.fileName.slice(0, 30)}`,
      title: c.fileName,
      quote: `${c.author.split(' ')[0]}: ${ask}`,
      draft: answer ? answer.reply : onIt,
      readback: answer ? `reply in the comment thread · ${answer.where ? `found in ${answer.where}` : 'from the file'}` : `reply in the doc + task${c.quoted ? ` · on "${c.quoted.slice(0, 40)}"` : ''}`,
      ...(answer?.where ? { claims: `from ${c.fileName.slice(0, 28)} · ${answer.where}` } : {}),
      primary: { id: 'reply', label: answer ? 'reply' : 'reply + task' },
      variants: [{ id: 'done', label: 'done, resolve' }],
      voiceEditable: true,
      confidence: 0.85,
      sources: [{ kind: 'drive', id: c.fileId, title: c.fileName }],
    }
    const alts = [
      ...(answer ? [{ label: 'on it + task', text: onIt, plan: [reply, task], readback: 'reply "on it" in the thread and add a task', primaryLabel: 'reply + task' }] : []),
      { label: 'done, resolve', text: 'Done.', plan: [done], readback: 'reply "Done." and resolve the comment', primaryLabel: 'resolve' },
    ]
    await upsertCard(userId, `comment:${c.commentId}`, card, answerStep ? [answerStep] : [reply, task], { alternatives: alts })
    log.debug({ file: c.fileName, author: c.author }, 'comment card prepared')
  }
}

const Answer = z.object({
  answerable: z.boolean().describe('true only if the file text clearly answers the question'),
  reply: z.string().describe("the reply in the thread, in the file owner's voice: one or two short sentences, pointing to where it is (slide, section, tab); no greeting"),
  where: z.string().describe('where in the file, 2-5 words, e.g. "appendix, slide 14"; empty if unclear'),
})

/** Reads the commented file and drafts an answer to the question, if the file holds one. */
export async function answerFromFile(userId: string, c: { fileId: string; fileName: string; content: string; quoted: string; author: string }) {
  const text = await fileText(userId, c.fileId, 12000)
  if (!text || /no text preview/.test(text)) return null
  const r = await structured({
    userId, model: 'fast', effort: 'low', maxTokens: 400,
    system: 'You answer a comment someone left on the user\'s file, using only the file\'s own text. Never invent: if the text does not clearly answer it, answerable=false. Slides are separated by blank lines; count them to name the slide.',
    input: `File: ${c.fileName}\nComment by ${c.author}: ${c.content}${c.quoted ? `\nOn the text: "${c.quoted}"` : ''}\n\n<file>\n${text}\n</file>`,
    schema: Answer,
  })
  return r.answerable && r.reply.trim() ? { reply: r.reply.trim(), where: r.where.trim() } : null
}

