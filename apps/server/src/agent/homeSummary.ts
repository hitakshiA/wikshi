import { z } from 'zod'
import { structured } from './llm.ts'
import { aiLeft } from './limits.ts'
import { log } from '../log.ts'
import { sql } from '../db.ts'

// Home's summaries: for each kind of thing waiting (replies, meetings, docs & tasks, FYI), two
// short sentences a person can take in at a glance, written by the fast model. They are cached
// per user and rewritten (1) when the glasses connect, (2) every 15 minutes while connected, and
// (3) when what's waiting changes, at most once every 2 minutes: an out-of-date summary would
// describe things already handled. Until one exists, Home shows a plain list of names.

export interface KindItems { id: string; name: string; items: { what: string; who?: string; does: string; gist?: string }[] }
interface Cached { sig: string; at: number; byKind: Record<string, string> }
const cache = new Map<string, Cached>()
const running = new Set<string>()
const MIN_GAP = 2 * 60e3
export const PERIOD = 15 * 60e3

const sigOf = (kinds: KindItems[]) => kinds.map(k => `${k.id}:${k.items.map(i => i.what + (i.who ?? '') + i.does + (i.gist ?? '')).join('|')}`).join('#')

/** The summary for each kind, from cache; asks for a refresh when the queue changed (or `force`). */
export function summaries(userId: string, kinds: KindItems[], onReady: () => void, force = false): Record<string, string> {
  const c = cache.get(userId)
  const sig = sigOf(kinds)
  const stale = !c || c.sig !== sig
  if ((force || stale) && !running.has(userId) && (force || !c || Date.now() - c.at > MIN_GAP)) void refresh(userId, kinds, sig, onReady)
  return c?.byKind ?? {}
}

async function refresh(userId: string, kinds: KindItems[], sig: string, onReady: () => void) {
  if (!kinds.length) { cache.set(userId, { sig, at: Date.now(), byKind: {} }); return }
  if ((await aiLeft(userId)) <= 0) return
  running.add(userId)
  try {
    const input = kinds.map(k => `<kind id="${k.id}" name="${k.name}" count="${k.items.length}">\n${k.items.slice(0, 12).map(i => `- ${i.what}${i.who ? ` for/from ${i.who}` : ''}: ${i.does}${i.gist ? ` — "${i.gist.slice(0, 140)}"` : ''}`).join('\n')}\n</kind>`).join('\n')
    const [u] = await sql<{ tz: string | null }[]>`select tz from users where id = ${userId}`
    const now = new Intl.DateTimeFormat('en-GB', { weekday: 'long', hour: '2-digit', minute: '2-digit', timeZone: u?.tz ?? 'UTC' }).format(new Date())
    const out = await structured({
      userId, model: 'fast', maxTokens: 3000,
      system: `You write the summaries on a smart-glasses Home screen. For each kind of waiting item, say what the person needs to do, in plain words they take in at a glance: 1 or 2 short, complete sentences, at most 115 characters in total (two lines on the lens). Every sentence must be finished: it is read whole on a small lens, never cut.
- Lead with the first names of the people in THESE items and what each needs ("<name> needs …, <name> asks …"). Group the rest ("3 more are quick yeses"). Only names that appear in the items: never a name from these instructions.
- Describe things by what they're about and what will happen ("an email, invite and task for the kickoff", "move the deal to In progress"), never by codes, IDs, step counts, row numbers or app internals. If an item's name looks like a code (letters and digits, "E2E", hashes), describe it by what it does instead.
- It is now ${now}. A deadline earlier today has passed: say it's overdue ("the logo was due at 4pm"), never as if it's still ahead.
- No markdown, no emoji, no quotes, no ISO dates. Never invent details beyond the items.`,
      input,
      schema: z.object({ kinds: z.array(z.object({ id: z.string(), summary: z.string() })) }),
    })
    const byKind: Record<string, string> = {}
    // a backstop for anything code-like that slipped through ("row 71f485", "E2E 839078")
    const human = (t: string) => t.replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}]/gu, '').replace(/\b(?:e2e|qa)\b\s*/gi, '').replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{6,}\b\s*/gi, '').replace(/\s{2,}/g, ' ').trim()
    // whole sentences only: past the limit, keep the sentences that fit rather than cutting one in half
    const whole = (t: string) => { if (t.length <= 125) return t; const cut = t.slice(0, 125); const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! ')); return end > 40 ? cut.slice(0, end + 1) : `${cut.slice(0, cut.lastIndexOf(' '))}…` }
    // a summary may only name people who are actually in its items (a model can echo an example instead)
    const named = (t: string) => [...t.matchAll(/\b([A-Z][a-z]{2,})(?=(?:'s)?\s+(?:needs|asks|wants|owes|is|was|has|sent|says|promised))/g)].map(m => m[1]!)
    for (const k of out.kinds) {
      const kind = kinds.find(x => x.id === k.id)
      const items = kind ? JSON.stringify(kind.items) : ''
      const text = whole(human(k.summary))
      byKind[k.id] = named(text).every(n => items.includes(n)) ? text : ''
    }
    cache.set(userId, { sig, at: Date.now(), byKind })
    onReady()
  } catch (err) {
    log.warn({ err: String(err), userId }, 'home summaries failed')
  } finally {
    running.delete(userId)
  }
}
