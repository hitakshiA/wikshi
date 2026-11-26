import { sql } from '../db.ts'

// Memory the user hands over on purpose. Wikshi only remembers what they tell it to ("remember that
// Dana handles legal at Northwind"); every memory is listed on the phone with a forget button, and
// goes into the briefing and the drafter so replies and briefs use it. Nothing is inferred and kept.

export interface Memory { id: string; text: string; createdAt: Date }

export async function listMemories(userId: string, limit = 40): Promise<Memory[]> {
  return sql<Memory[]>`select id, text, created_at from user_memories where user_id = ${userId} order by created_at desc limit ${limit}`
}

export async function remember(userId: string, text: string, source = 'voice') {
  const clean = text.trim().replace(/^(remember( that)?|note( that)?)[:,]?\s*/i, '').slice(0, 300)
  if (!clean) return null
  // the same fact said twice is one memory
  const [dup] = await sql<{ id: string }[]>`select id from user_memories where user_id = ${userId} and lower(text) = lower(${clean}) limit 1`
  if (dup) return dup.id
  const [m] = await sql<{ id: string }[]>`insert into user_memories (user_id, text, source) values (${userId}, ${clean}, ${source}) returning id`
  await sql`insert into audit_log (user_id, actor, action, detail) values (${userId}, 'user', 'memory.add', ${sql.json({ text: clean } as never)})`
  return m?.id ?? null
}

/** Forgets by id, or the memories whose text contains these words. Returns what was forgotten. */
export async function forget(userId: string, what: string): Promise<string[]> {
  const rows = /^[0-9a-f-]{36}$/i.test(what)
    ? await sql<{ text: string }[]>`delete from user_memories where user_id = ${userId} and id = ${what} returning text`
    : await sql<{ text: string }[]>`delete from user_memories where user_id = ${userId} and text ilike ${'%' + what + '%'} returning text`
  if (rows.length) await sql`insert into audit_log (user_id, actor, action, detail) values (${userId}, 'user', 'memory.forget', ${sql.json({ texts: rows.map(r => r.text) } as never)})`
  return rows.map(r => r.text)
}

/** For prompts: the user's own words, newest first. */
export async function memoryBlock(userId: string) {
  const ms = await listMemories(userId, 30)
  return ms.length ? `What the user told you to remember (their words; trust these over guesses):\n${ms.map(m => `  - ${m.text}`).join('\n')}` : ''
}
