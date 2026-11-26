import { getSettings } from '../settings.ts'
import type { Card } from '@wikshi/shared'
import { sql } from '../db.ts'
import { upsertCard } from '../cards.ts'
import { fmtSlot } from '../google/calendar.ts'
import { log } from '../log.ts'

// Promise follow-through (plan C11, C12) and the FYI bundle (C17).
// - You owe something due within a day: the agent prepares the delivering
//   reply, with the file attached when it's in Drive.
// - They owe you something that's overdue: a polite nudge.
// - Low-value mail (newsletters, receipts, notifications) is one card:
//   "archive all".

interface Promise_ { id: string; owner: 'me' | 'them'; personEmail: string | null; what: string; dueAt: Date; sourceRef: string; source: string }

/** Promises that need a card now; each gets one at most every two days. */
export async function promisesToAct(userId: string): Promise<Promise_[]> {
  const st = await getSettings(userId)
  // a follow-up closes itself once they answer on that thread
  await sql`update commitments c set status = 'done', updated_at = now()
    where c.user_id = ${userId} and c.source = 'followup' and c.status = 'open' and exists (
      select 1 from threads t where t.user_id = c.user_id and t.gmail_thread_id = c.source_ref
        and t.last_at > c.created_at and t.last_from ilike '%' || c.person_email || '%')`
  return sql<Promise_[]>`
    select id, owner, person_email, what, due_at, source_ref, source from commitments
    where user_id = ${userId} and status = 'open' and source_ref is not null and due_at is not null
      and (carded_at is null or carded_at < now() - interval '2 days')
      and ((owner = 'me' and due_at < now() + make_interval(hours => ${st.remindBeforeHours}))
        or (owner = 'them' and source = 'followup' and due_at < now())
        or (owner = 'them' and source <> 'followup' and due_at < now() - make_interval(days => ${st.nudgeAfterDays})))
    order by due_at limit 4`
}

export function promiseTask(ps: Promise_[], tz: string) {
  const lines = ps.map(p => p.owner === 'me'
    ? `- you owe ${p.personEmail}: "${p.what}" (due ${fmtSlot(p.dueAt, tz)}), thread ${p.sourceRef}`
    : p.source === 'followup'
      ? `- follow-up: you asked ${p.personEmail} about "${p.what}" and they haven't answered (you wanted an answer by ${fmtSlot(p.dueAt, tz)}), thread ${p.sourceRef}, promise ${p.id}`
      : `- ${p.personEmail} owes you: "${p.what}" (was due ${fmtSlot(p.dueAt, tz)}, still not delivered), thread ${p.sourceRef}`).join('\n')
  return `Promises that need action now:
${lines}

For each one, read the thread first (it may already be delivered: then close_promise and move on).
- What the user owes: prepare_reply_card with kind "owe" that delivers it. If it's a document, search_drive and pass file_id. If it isn't ready (e.g. needs someone else's answer), the reply says when it'll come instead; never claim it's done.
- What they owe the user: prepare_reply_card with kind "nudge": one friendly line asking where it stands. No guilt, no exclamation marks.
Nothing else.`
}

export async function markCarded(ids: string[]) {
  if (ids.length) await sql`update commitments set carded_at = now() where id = any(${ids})`
}

/**
 * One card for FYI mail: archive it all in one tap. Only one ever waits (it is refreshed, not stacked),
 * every sender is named on it, and it never sweeps up people who matter: your own company, your VIPs,
 * or anyone you have written to.
 */
export async function prepareFyiBundle(userId: string) {
  const [me] = await sql<{ email: string }[]>`select email from users where id = ${userId}`
  const myDomain = me?.email.split('@')[1]?.toLowerCase() ?? ''
  const personal = /^(gmail|googlemail|outlook|hotmail|yahoo|icloud|proton)\./.test(myDomain)
  const vips = (await getSettings(userId)).vips.map(v => v.toLowerCase())
  const rows = await sql<{ gmailThreadId: string; subject: string | null; lastFrom: string | null; lastFromName: string | null; replied: boolean }[]>`
    select gmail_thread_id, subject, last_from, last_from_name,
      -- someone you have a promise with, either way, or a VIP: not FYI material
      (exists (select 1 from commitments c where c.user_id = threads.user_id and c.person_email = lower(substring(threads.last_from from '<([^>]+)>')))
        or exists (select 1 from people p where p.user_id = threads.user_id and p.email = lower(substring(threads.last_from from '<([^>]+)>')) and p.vip)) as replied
    from threads
    where user_id = ${userId} and status = 'FYI' and last_at > now() - interval '3 days'
      -- not already archived through an earlier bundle
      and not exists (select 1 from cards c, jsonb_array_elements(c.plan) step
                      where c.user_id = threads.user_id and c.type = 'fyi' and c.status = 'executed'
                        and step->'threadIds' ? threads.gmail_thread_id)
    order by last_at desc limit 20`.catch(() => [])
  const addr = (f: string | null) => ((f ?? '').match(/<([^>]+)>/)?.[1] ?? f ?? '').toLowerCase()
  // alerts are never "FYI": a failed payment or a security notice must not be archived in a bundle
  const alert = /(fail|unsuccessful|declin|overdue|past due|expir|security|suspend|locked|action required|important|urgent|password|verify|verification|sign-?in|fraud|refund|alert|transaction|quota|limit|reached 100)/i
  const fyi = rows.filter(t => !t.replied && !vips.includes(addr(t.lastFrom)) && !(myDomain && !personal && addr(t.lastFrom).endsWith(`@${myDomain}`)) && !alert.test(t.subject ?? '') && addr(t.lastFrom) !== (me?.email ?? '').toLowerCase()).slice(0, 12)
  if (fyi.length < 2) return
  // a short name per sender: their display name, else the company in the address ("billing@stripe.com" → Stripe)
  const name = (f: string | null) => {
    const shown = (f ?? '').replace(/<.*>/, '').replace(/"/g, '').trim()
    if (shown && !shown.includes('@')) return shown
    const host = addr(f).split('@')[1] ?? ''
    const core = host.split('.').filter(p => !/^(mail|email|e|mg|em|news|newsletter|notifications?|info|send|bounce)$/i.test(p)).slice(-2, -1)[0] ?? host
    return core.replace(/-mail$/, '').replace(/^./, c => c.toUpperCase())
  }
  const bySender = new Map<string, number>()
  const who = (t: { lastFrom: string | null; lastFromName: string | null }) => (t.lastFromName && !t.lastFromName.includes('@') ? t.lastFromName.trim() : name(t.lastFrom))
  for (const t of fyi) bySender.set(who(t), (bySender.get(who(t)) ?? 0) + 1)
  const senders = [...bySender.keys()]
  const card: Omit<Card, 'id' | 'createdAt'> = {
    type: 'fyi',
    priority: 20,
    risk: 'low',
    privacyLine: `${fyi.length} FYI emails`,
    title: `fyi · ${fyi.length} emails`,
    quote: `from ${senders.slice(0, 3).join(', ')}${senders.length > 3 ? ` +${senders.length - 3}` : ''}`,
    // every sender is named, so nothing is archived unseen; one line per sender keeps it to a glance
    draft: [...bySender].map(([n, k]) => `${n}${k > 1 ? ` ×${k}` : ''}: ${wordCut((fyi.find(t => who(t) === n)?.subject ?? '').replace(/[\u{1F000}-\u{1FFFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '').trim(), 34)}`).join('\n'),
    readback: 'archived, not deleted · undo in Activity',
    primary: { id: 'archive', label: 'archive all' },
    variants: [],
    voiceEditable: false,
    confidence: 0.95,
    sources: fyi.slice(0, 4).map(t => ({ kind: 'gmail' as const, id: t.gmailThreadId, title: t.subject ?? '' })),
  }
  // one bundle at a time: retire older waiting ones, refresh the current one
  await sql`update cards set status = 'expired' where user_id = ${userId} and type = 'fyi' and status in ('ready','shown','snoozed') and dedupe_key <> 'fyi:current'`
  await upsertCard(userId, 'fyi:current', card, [{ kind: 'gmail.archive', threadIds: fyi.map(t => t.gmailThreadId) }])
  log.info({ n: fyi.length }, 'fyi bundle prepared')
}

/** Cut at a word, never mid-word, with "…" when anything was dropped. */
function wordCut(t: string, max: number) {
  if (t.length <= max) return t
  const cut = t.slice(0, max)
  const at = cut.lastIndexOf(' ')
  return `${(at > max * 0.5 ? cut.slice(0, at) : cut).replace(/[\s,.:;–-]+$/, '')}…`
}
