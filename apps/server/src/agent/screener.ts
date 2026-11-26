import type { Card, PlanStep } from '@wikshi/shared'
import { sql } from '../db.ts'
import { getSettings, setSettings } from '../settings.ts'
import { sentTo } from '../google/gmail.ts'
import { upsertCard, refreshHome } from '../cards.ts'
import { log } from '../log.ts'

// The screener (HEY's idea, which its reviewers call the one killer feature). Mail from someone the
// user has never written to doesn't go straight into their queue: it waits on one card, "3 new
// people wrote", and one tap lets them in (their prepared replies show) or screens them out
// (archived, and they stay quiet). It mirrors the second tap Wikshi asks before writing to
// someone new.

const INBOUND = new Set(['reply', 'schedule', 'rsvp', 'comment'])
const known = new Map<string, { first: boolean; at: number }>()

/** Should this card wait for the screener? 'held' = wait, 'drop' = they were screened out, undefined = show. */
export async function screenVerdict(userId: string, card: Omit<Card, 'id' | 'createdAt'>, plan: PlanStep[]): Promise<'held' | 'drop' | undefined> {
  const email = card.personEmail?.toLowerCase()
  if (!email || !INBOUND.has(card.type)) return undefined
  // a new email Wikshi would start (not a reply in their thread) is the outbound guard's job, not this
  if (card.type === 'reply' && !plan.some(s => (s.kind === 'gmail.send' || s.kind === 'gmail.draft') && s.threadId)) return undefined
  if (!(await getSettings(userId)).screener) return undefined
  const [row] = await sql<{ verdict: string }[]>`select verdict from screened where user_id = ${userId} and email = ${email}`
  if (row?.verdict === 'in') return undefined
  if (row?.verdict === 'out') return 'drop'
  if (row?.verdict === 'pending') return 'held'
  const [me] = await sql<{ email: string }[]>`select email from users where id = ${userId}`
  if (me?.email.toLowerCase() === email) return undefined
  const key = `${userId}:${email}`
  let hit = known.get(key)
  if (!hit || Date.now() - hit.at > 10 * 60e3) {
    const first = (await sentTo(userId, email, 1).catch(() => ['?'])).length === 0
    hit = { first, at: Date.now() }
    known.set(key, hit)
  }
  const name = card.title.split(' · ')[0] || null
  await sql`insert into screened (user_id, email, verdict, name) values (${userId}, ${email}, ${hit.first ? 'pending' : 'in'}, ${name})
    on conflict (user_id, email) do nothing`
  return hit.first ? 'held' : undefined
}

/** The one screener card: everyone waiting to be let in, with what they wrote about. */
export async function refreshScreener(userId: string) {
  const held = await sql<{ email: string; name: string | null; quote: string | null; title: string | null; threadIds: string[] }[]>`
    select s.email, s.name, (array_agg(c.payload->>'quote'))[1] as quote, (array_agg(c.payload->>'title'))[1] as title,
      array_remove(array_agg(distinct (select st->>'threadId' from jsonb_array_elements(c.plan) st where st->>'threadId' <> '' limit 1)), null) as thread_ids
    from screened s join cards c on c.user_id = s.user_id and lower(c.payload->>'personEmail') = s.email and c.status = 'held'
    where s.user_id = ${userId} and s.verdict = 'pending' group by s.email, s.name order by max(c.created_at) desc limit 8`
  if (!held.length) {
    await sql`update cards set status = 'expired' where user_id = ${userId} and type = 'screener' and status in ('ready','shown')`
    return
  }
  const emails = held.map(h => h.email)
  const cap = (w: string) => w.replace(/\b\w/g, c => c.toUpperCase())
  const lines = held.map(h => `${cap(h.name ?? h.email.split('@')[0]!)} · ${(h.quote ?? h.title ?? 'wrote to you').replace(/^"|"$/g, '').slice(0, 40)}`)
  const n = held.length
  const card: Omit<Card, 'id' | 'createdAt'> = {
    type: 'screener',
    priority: 60,
    risk: 'low',
    privacyLine: `${n} new ${n === 1 ? 'person' : 'people'} wrote`,
    title: `${n} first-time`,
    quote: `${n === 1 ? 'someone new' : `${n} people`} you've never written to`,
    draft: lines.join('\n'),
    readback: emails.join(', '),
    primary: { id: 'in', label: n === 1 ? 'let them in' : 'let them all in' },
    variants: [{ id: 'out', label: 'screen out' }],
    voiceEditable: false,
    confidence: 1,
    personEmail: emails[0],
    sources: [],
  }
  const threadIds = held.flatMap(h => h.threadIds)
  await upsertCard(userId, 'screener', card, [{ kind: 'sender.screen', emails, verdict: 'in' }], {
    alternatives: [{ label: 'screen out', text: `${lines.join('\n')}\nTheir mail is archived and they won't show again.`, plan: [{ kind: 'sender.screen', emails, verdict: 'out' }, ...(threadIds.length ? [{ kind: 'gmail.archive' as const, threadIds }] : [])], primaryLabel: 'screen out' }],
  })
}

/** The user decided: in → their held cards join the queue; out → they're quiet and their cards go. */
export async function decideScreen(userId: string, emails: string[], verdict: 'in' | 'out') {
  const list = emails.map(e => e.toLowerCase())
  await sql`update screened set verdict = ${verdict}, updated_at = now() where user_id = ${userId} and email = any(${list})`
  if (verdict === 'in') await sql`update cards set status = 'ready' where user_id = ${userId} and status = 'held' and lower(payload->>'personEmail') = any(${list})`
  else {
    await sql`update cards set status = 'expired' where user_id = ${userId} and status = 'held' and lower(payload->>'personEmail') = any(${list})`
    const st = await getSettings(userId)
    const quiet = [...new Set([...st.quietSenders.map(x => x.toLowerCase()), ...list])]
    await setSettings(userId, { quietSenders: quiet }, 'user')
  }
  log.info({ userId, n: list.length, verdict }, 'screener decided')
  void refreshHome(userId)
}
