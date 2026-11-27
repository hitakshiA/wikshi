import type { FastifyInstance } from 'fastify'
import { createHash, randomBytes } from 'node:crypto'
import { sql } from './db.ts'
import { config } from './config.ts'
import { log } from './log.ts'
import { runJob } from './agent/wikshi.ts'
import { refreshHome } from './cards.ts'

// "Hey Even, what's waiting for me?" Even AI's Add Agent setting (Settings → Even AI →
// Agent configuration) points Even's own assistant at a URL with a token. Even transcribes
// the speech and POSTs an OpenAI-style chat request with only the latest utterance; whatever
// we return in choices[0].message.content is shown on the lens (≈ one screen, plain text).
// Wikshi answers from your mail, calendar, docs and Notion, and anything that would act
// (a reply, an invite, a task) is prepared as a card: nothing is sent from here.

export const EVEN_AGENT_PATH = '/even-ai'
export const evenAgentUrl = () => new URL(`${EVEN_AGENT_PATH}/v1/chat/completions`, config.PUBLIC_BASE_URL).toString()
const hash = (t: string) => createHash('sha256').update(t).digest('hex')

/** A fresh token for this user (replaces the old one). Shown once. */
export async function newEvenToken(userId: string) {
  const token = `wk_even_${randomBytes(24).toString('base64url')}`
  await sql`insert into even_agent_tokens (user_id, token_hash) values (${userId}, ${hash(token)})
    on conflict (user_id) do update set token_hash = excluded.token_hash, created_at = now(), last_used_at = null`
  return token
}
export async function evenTokenInfo(userId: string) {
  const [r] = await sql<{ createdAt: Date; lastUsedAt: Date | null }[]>`select created_at, last_used_at from even_agent_tokens where user_id = ${userId}`
  return r ?? null
}
export async function removeEvenToken(userId: string) { await sql`delete from even_agent_tokens where user_id = ${userId}` }

// Even sends only the latest utterance, so a short memory makes "and the second one?" work
const recent = new Map<string, { at: number; turns: { q: string; a: string }[] }>()
const busy = new Set<string>()

/** Plain text that fits the lens: no markdown or emoji, cut on a sentence boundary. */
export function forEvenLens(text: string, max = 400) {
  let t = text.replace(/[*_`#>]+/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/^\s*[-•]\s*/gm, '').replace(/\s*\n\s*/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max)
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '))
  t = end > max * 0.5 ? cut.slice(0, end + 1) : `${cut.slice(0, cut.lastIndexOf(' '))}…`
  return t
}

const completion = (content: string) => ({
  id: `wk-${Date.now()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'wikshi',
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
})

export function evenAgentRoutes(app: FastifyInstance) {
  const handler = async (req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
    const auth = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim()
    const [row] = auth ? await sql<{ userId: string }[]>`select user_id from even_agent_tokens where token_hash = ${hash(auth)}` : []
    if (!row) return reply.code(401).send({ error: { message: 'Wikshi: this token is not connected. Make a new one at wikshi.xyz/app/even-ai' } })
    const userId = row.userId
    const body = (req.body ?? {}) as { messages?: { role?: string; content?: unknown }[] }
    const last = [...(body.messages ?? [])].reverse().find(m => m.role === 'user')
    const said = (typeof last?.content === 'string' ? last.content : Array.isArray(last?.content) ? (last!.content as { text?: string }[]).map(p => p.text ?? '').join(' ') : '').trim()
    if (!said) return reply.send(completion('Ask me about your day, your inbox or a meeting.'))
    if (busy.has(userId)) return reply.send(completion('Still working on your last question. Ask again in a moment.'))
    busy.add(userId)
    void sql`update even_agent_tokens set last_used_at = now() where user_id = ${userId}`
    const mem = recent.get(userId)
    const turns = mem && Date.now() - mem.at < 10 * 60_000 ? mem.turns : []
    const t0 = Date.now()
    try {
      const task = `The user just spoke to Even AI, the assistant built into their Even G2 glasses, and Even passed it to you. The Wikshi app is not open, so you cannot show a card on their lens now.
${turns.length ? `Earlier in this exchange:\n${turns.map(t => `They: ${t.q}\nYou: ${t.a}`).join('\n')}\n` : ''}They said: "${said.replace(/"/g, "'")}"

Reply for a small heads-up display: plain sentences only, no markdown, no lists, no emoji, at most 380 characters. Lead with the answer.
- Questions (their day, inbox, a person, a meeting, a doc, what they owe): answer from their real data using your tools.
- Anything that would send, share, book, change or create (a reply, an invite, a task, a doc edit, a reminder, a follow-up): prepare it as a card with your tools, then say what is ready and end with "Open Wikshi and tap to send." (or "tap to do it"). Never say something was sent or done unless a tool did it.
- If you can't do it from here, say so in one line.`
      const r = await runJob(userId, task, 14, 'low') // someone is waiting on their glasses: quick, not deep
      const text = forEvenLens(r.ok ? r.result : 'Wikshi could not answer that just now. Try again, or open Wikshi.')
      recent.set(userId, { at: Date.now(), turns: [...turns, { q: said, a: text }].slice(-3) })
      void refreshHome(userId) // a card it prepared shows up next time Wikshi opens
      log.info({ userId, ms: Date.now() - t0, ok: r.ok, chars: text.length }, 'hey even answered')
      return reply.send(completion(text))
    } catch (err) {
      log.warn({ err: String(err), userId }, 'hey even failed')
      return reply.send(completion('Wikshi could not answer that just now. Try again, or open Wikshi.'))
    } finally {
      busy.delete(userId)
    }
  }
  // Even posts to exactly the URL you typed; accept the bare path and the usual OpenAI suffix
  app.post(EVEN_AGENT_PATH, handler)
  app.post(`${EVEN_AGENT_PATH}/v1/chat/completions`, handler)
  app.post(`${EVEN_AGENT_PATH}/chat/completions`, handler)
}
