import { sql } from '../db.ts'
import { fmtSlot } from '../google/calendar.ts'
import { log } from '../log.ts'

// Starting the lookups while the wearer is still talking. As soon as the partial transcript names
// someone Wikshi knows ("move the supplier call with Kevin…"), their recent threads, open promises
// and next meeting are read, so the turn starts with them in hand: the agent skips the
// find-contact / search-mail round trips it would otherwise make after the user stops speaking.
// This uses speculative tool execution from partial speech.

interface Person { email: string; name: string; first: string }
const roster = new Map<string, { at: number; people: Person[] }>()
const cache = new Map<string, { at: number; text: Promise<string> }>() // userId:email → context

async function peopleOf(userId: string): Promise<Person[]> {
  const have = roster.get(userId)
  if (have && Date.now() - have.at < 10 * 60_000) return have.people
  const rows = await sql<{ email: string; name: string }[]>`
    (select email, name from people where user_id = ${userId} and name is not null order by last_contact_at desc nulls last limit 200)
    union
    (select distinct a->>'email' as email, a->>'name' as name from events e, jsonb_array_elements(e.attendees) a
      where e.user_id = ${userId} and e.start_at between now() - interval '2 days' and now() + interval '14 days'
        and a->>'name' is not null and coalesce((a->>'self')::boolean, false) = false)`
  const people = rows.filter(r => r.email && r.name).map(r => ({ email: r.email.toLowerCase(), name: r.name, first: r.name.split(/\s+/)[0]!.toLowerCase() })).filter(p => p.first.length > 2)
  roster.set(userId, { at: Date.now(), people })
  return people
}

/** The people named in what was said so far (by first or full name). */
async function named(userId: string, text: string): Promise<Person[]> {
  const words = new Set(text.toLowerCase().match(/[a-z0-9][a-z0-9'-]+/g) ?? [])
  const lower = text.toLowerCase()
  const hits = (await peopleOf(userId)).filter(p => words.has(p.first) || words.has(p.first.replace(/'s$/, '')) || lower.includes(p.name.toLowerCase()))
  // a first name shared by several people: keep them all (the agent asks "which Sam?")
  const seen = new Set<string>()
  return hits.filter(p => (seen.has(p.email) ? false : (seen.add(p.email), true))).slice(0, 4)
}

async function contextOf(userId: string, p: Person, tz: string): Promise<string> {
  const [threads, promises, events, person] = await Promise.all([
    sql<{ gmailThreadId: string; subject: string | null; status: string | null; summary: string | null; lastAt: Date | null }[]>`
      select gmail_thread_id, subject, status, summary, last_at from threads where user_id = ${userId}
        and (exists (select 1 from unnest(participants) x where lower(x) like ${'%' + p.email + '%'}) or last_from ilike ${'%' + p.email + '%'}) order by last_at desc nulls last limit 3`,
    sql<{ owner: string; what: string; dueAt: Date | null }[]>`
      select owner, what, due_at from commitments where user_id = ${userId} and status = 'open' and lower(person_email) = ${p.email} limit 4`,
    sql<{ gcalEventId: string; title: string | null; startAt: Date | null }[]>`
      select gcal_event_id, title, start_at from events where user_id = ${userId} and status is distinct from 'cancelled'
        and start_at > now() - interval '1 hour' and attendees @> ${sql.json([{ email: p.email }] as never)} order by start_at limit 2`,
    sql<{ org: string | null; tz: string | null }[]>`select org, tz from people where user_id = ${userId} and lower(email) = ${p.email} limit 1`,
  ])
  const lines = [`${p.name} <${p.email}>${person[0]?.org ? ` · ${person[0].org}` : ''}${person[0]?.tz ? ` · time zone ${person[0].tz}` : ''}`]
  for (const t of threads) lines.push(`  thread=${t.gmailThreadId} "${t.subject ?? ''}" ${t.status ?? ''}${t.summary ? `: ${t.summary.slice(0, 140)}` : ''}`)
  for (const c of promises) lines.push(`  ${c.owner === 'me' ? 'you owe them' : 'they owe you'}: ${c.what}${c.dueAt ? ` (due ${fmtSlot(c.dueAt, tz)})` : ''}`)
  for (const e of events) lines.push(`  event=${e.gcalEventId} ${e.startAt ? fmtSlot(e.startAt, tz) : ''} ${e.title ?? ''}`)
  return lines.join('\n')
}

function load(userId: string, p: Person, tz: string) {
  const key = `${userId}:${p.email}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < 90_000) return hit.text
  const text = contextOf(userId, p, tz).catch(err => { log.debug({ err: String(err) }, 'prefetch failed'); return '' })
  cache.set(key, { at: Date.now(), text })
  if (cache.size > 500) for (const k of [...cache.keys()].slice(0, 100)) cache.delete(k)
  return text
}

/** Called with each partial transcript: starts reading about anyone just named. */
export function notePartial(userId: string, text: string, tz: string) {
  void named(userId, text).then(ps => { for (const p of ps) void load(userId, p, tz) }).catch(() => {})
}

/** The people block for this turn (already read, if they were named before the user let go). */
export async function peopleBlock(userId: string, transcript: string, tz: string): Promise<string> {
  const ps = await named(userId, transcript).catch(() => [] as Person[])
  if (!ps.length) return ''
  const parts = (await Promise.all(ps.map(p => load(userId, p, tz)))).filter(Boolean)
  return parts.length ? `<people_named>\nPeople the user may mean, matched by name and already looked up. A hint only: if the request is about a meeting or thread, its own attendees and senders win; never stop to confirm an address because it is listed here; just act, and skip find_contact for anyone below.\n${parts.join('\n')}\n</people_named>` : ''
}
