import type { Card, PlanStep } from '@wikshi/shared'
import { z } from 'zod'
import { sql } from '../db.ts'
import { structured } from './llm.ts'
import { upsertCard } from '../cards.ts'
import { lastMessageMeta } from '../google/gmail.ts'
import { cityOf, fmtSlot, freeSlots, workWindow, zonedTime, type EventRow } from '../google/calendar.ts'
import { log } from '../log.ts'

const fmtWhen = (d: Date, tz: string) =>
  new Intl.DateTimeFormat('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: tz }).format(d)
const mins = (e: EventRow) => (e.endAt && e.startAt ? Math.round((e.endAt.getTime() - e.startAt.getTime()) / 60000) : 30)
const first = (email: string | null, name?: string | null) => (name ?? email ?? '').split(/[ @.]/)[0]?.toLowerCase() ?? ''

/** RSVP cards for invites still waiting on the user (with conflict detection). */
export async function prepareInviteCards(userId: string) {
  const [u] = await sql<{ email: string; tz: string }[]>`select email, tz from users where id = ${userId}`
  if (!u) return
  const invites = await sql<EventRow[]>`
    select id, gcal_event_id, title, start_at, end_at, attendees, my_response, organizer, meet_link, status from events
    where user_id = ${userId} and my_response = 'needsAction' and status is distinct from 'cancelled'
      and start_at > now() and organizer is distinct from ${u.email}`
  for (const ev of invites) {
    const [clash] = await sql<{ title: string | null; startAt: Date; endAt: Date }[]>`
      select title, start_at, end_at from events where user_id = ${userId} and id <> ${ev.id}
        and status is distinct from 'cancelled' and (my_response = 'accepted' or my_response is null) and start_at < ${ev.endAt} and end_at > ${ev.startAt}
      order by start_at limit 1`
    const orgEmail = ev.attendees.find(a => a.organizer)?.email ?? ev.organizer ?? ''
    const [p] = await sql<{ name: string | null }[]>`select name from people where user_id = ${userId} and email = ${orgEmail}`
    const org = { email: orgEmail, name: p?.name ?? ev.attendees.find(a => a.organizer)?.name ?? orgEmail.split('@')[0] }
    const others = ev.attendees.filter(a => !a.self).length + (ev.attendees.some(a => a.organizer) ? 0 : 1)
    const when = `${fmtWhen(ev.startAt!, u.tz)} (${mins(ev)}m)`
    const accept: PlanStep[] = [{ kind: 'calendar.rsvp', eventId: ev.gcalEventId, response: 'accepted' }]
    const decline: PlanStep[] = [{ kind: 'calendar.rsvp', eventId: ev.gcalEventId, response: 'declined' }]
    const tentative: PlanStep[] = [{ kind: 'calendar.rsvp', eventId: ev.gcalEventId, response: 'tentative' }]
    const clashText = clash ? `overlaps ${clash.title ?? 'another event'} ${fmtWhen(clash.startAt, u.tz)}` : 'you are free then'
    const card: Omit<Card, 'id' | 'createdAt'> = {
      type: 'rsvp',
      priority: clash ? 70 : 55,
      risk: 'low',
      privacyLine: `${first(org.email, org.name)} invited you`,
      title: `invite · ${(org.name ?? org.email).toLowerCase()}`,
      quote: `${ev.title ?? 'meeting'} · ${when}`,
      draft: clash ? `Decline: it ${clashText}.` : `Accept: ${clashText}.`,
      readback: clash ? `◆ ${clashText}` : `with ${others} ${others === 1 ? 'person' : 'people'} · ${ev.meetLink ? 'Meet link' : 'no call link'}`,
      primary: { id: 'do', label: clash ? 'decline' : 'accept' },
      variants: clash ? [{ id: 'a0', label: 'accept anyway' }, { id: 'a1', label: 'maybe' }] : [{ id: 'a0', label: 'decline' }, { id: 'a1', label: 'maybe' }],
      voiceEditable: false,
      confidence: 0.9,
      personEmail: org.email,
      sources: [{ kind: 'calendar', id: ev.gcalEventId, title: ev.title ?? '' }],
    }
    // C2: decline, and offer the organizer two free times of the same length
    const propose = clash ? await proposal(userId, u.tz, ev, org) : null
    if (propose) card.variants.unshift({ id: 'propose', label: 'propose times' })
    const alternatives = clash
      ? [...(propose ? [propose] : []), { label: 'accept anyway', text: `Accept, despite the overlap.`, plan: accept, primaryLabel: 'accept' }, { label: 'maybe', text: 'Reply maybe.', plan: tentative, primaryLabel: 'maybe' }]
      : [{ label: 'decline', text: 'Decline this invite.', plan: decline, primaryLabel: 'decline' }, { label: 'maybe', text: 'Reply maybe.', plan: tentative, primaryLabel: 'maybe' }]
    await upsertCard(userId, `rsvp:${ev.gcalEventId}`, card, clash ? decline : accept, { alternatives })
  }
}

/** "Decline and propose two other times" for an invite that clashes. */
async function proposal(userId: string, tz: string, ev: EventRow, org: { email: string; name?: string | null }) {
  if (!org.email) return null
  const slots = await freeSlots(userId, { minutes: mins(ev), days: 7, count: 2, windows: [await workWindow(userId, tz)] }).catch(() => [])
  if (slots.length < 2) return null
  const [A, B] = slots as [Date, Date]
  const name = (org.name ?? '').split(/\s+/)[0] || 'there'
  const text = `Hi ${name}, I can't make ${ev.title ?? 'this'} at ${fmtWhen(ev.startAt!, tz)}, I have a clash. Could ${fmtWhen(A, tz)} or ${fmtWhen(B, tz)} (${cityOf(tz)} time) work instead?`
  const plan: PlanStep[] = [
    { kind: 'calendar.rsvp', eventId: ev.gcalEventId, response: 'declined' },
    { kind: 'gmail.send', threadId: '', to: [org.email], subject: `New time for ${ev.title ?? 'our meeting'}?`, body: text },
  ]
  return { label: 'propose times', text, plan, readback: `decline + email ${org.email}`, primaryLabel: 'decline + propose' }
}

// ---- conflicts (C4): two of your own events overlap ------------------------------------------
export async function prepareConflictCards(userId: string) {
  const [u] = await sql<{ email: string; tz: string }[]>`select email, tz from users where id = ${userId}`
  if (!u) return
  const evs = await sql<EventRow[]>`
    select id, gcal_event_id, title, start_at, end_at, attendees, my_response, organizer, meet_link, status from events
    where user_id = ${userId} and status is distinct from 'cancelled' and (my_response = 'accepted' or my_response is null)
      and start_at > now() and start_at < now() + interval '3 days' order by start_at`
  const others = (e: EventRow) => e.attendees.filter(a => !a.self).length
  const mine = (e: EventRow) => !e.organizer || e.organizer.toLowerCase() === u.email.toLowerCase()
  for (let i = 0; i < evs.length; i++) for (let j = i + 1; j < evs.length; j++) {
    const a = evs[i]!, b = evs[j]!
    if (!(a.startAt! < b.endAt! && b.startAt! < a.endAt!)) continue
    if (!others(a) && !others(b)) continue // two solo blocks: not worth a card
    // act on the side that disturbs fewer people
    const [give, keep] = others(a) <= others(b) ? [a, b] : [b, a]
    const fix = async (e: EventRow) => {
      if (mine(e)) {
        const [slot] = await freeSlots(userId, { minutes: mins(e), days: 5, count: 1, windows: [await workWindow(userId, u.tz)] }).catch(() => [])
        if (!slot) return null
        const end = new Date(slot.getTime() + mins(e) * 60e3)
        return { label: `move ${short(e)}`, text: `Move ${e.title ?? 'it'} to ${fmtWhen(slot, u.tz)}${others(e) ? ' and let attendees know' : ''}.`,
          plan: [{ kind: 'calendar.move', eventId: e.gcalEventId, start: slot.toISOString(), end: end.toISOString(), notify: others(e) > 0 }] as PlanStep[],
          primaryLabel: 'move' }
      }
      return { label: `decline ${short(e)}`, text: `Decline ${e.title ?? 'it'}; the organizer is told.`,
        plan: [{ kind: 'calendar.rsvp', eventId: e.gcalEventId, response: 'declined' }] as PlanStep[], primaryLabel: 'decline' }
    }
    const main = await fix(give)
    const alt = await fix(keep)
    if (!main) continue
    const card: Omit<Card, 'id' | 'createdAt'> = {
      type: 'conflict',
      priority: 75,
      risk: 'low',
      privacyLine: 'Two meetings overlap',
      title: `${fmtWhen(a.startAt!, u.tz)}`,
      quote: `${a.title ?? 'event'} overlaps ${b.title ?? 'event'}`,
      draft: main.text,
      readback: `keeps ${keep.title ?? 'the other'}${whoIn(keep) ? ` with ${whoIn(keep)}` : ''}`,
      primary: { id: 'do', label: main.primaryLabel },
      variants: alt ? [{ id: 'alt', label: alt.label }] : [],
      voiceEditable: false,
      confidence: 0.8,
      sources: [{ kind: 'calendar', id: a.gcalEventId, title: a.title ?? '' }, { kind: 'calendar', id: b.gcalEventId, title: b.title ?? '' }],
    }
    await upsertCard(userId, `conflict:${[a.gcalEventId, b.gcalEventId].sort().join(':')}`, card, main.plan, {
      alternatives: alt ? [{ ...alt, readback: `keeps ${give.title ?? 'the other'}` }] : [],
    })
  }
}
const short = (e: EventRow) => { const t = (e.title ?? 'event').split(/\s+[·:-]\s+/)[0]!; return t.length > 22 ? `${t.slice(0, 21)}…` : t }
/** "Jay" or "Jay and Priya" or "Jay and 3 others": the people a meeting affects, by name. */
const whoIn = (e: EventRow) => {
  const names = e.attendees.filter(a => !a.self).map(a => (a.name ?? a.email.split('@')[0]!).split(/[\s._]/)[0]!).map(n => n.charAt(0).toUpperCase() + n.slice(1))
  return names.length <= 2 ? names.join(' and ') : `${names[0]} and ${names.length - 1} others`
}

// ---- scheduling ("can we meet next week?") ---------------------------------------
const Ask = z.object({
  minutes: z.number().describe('meeting length in minutes; 30 if not stated'),
  theirTz: z.string().describe("IANA time zone of the other person if evident from the thread (signature, city, offset), else ''"),
  theirFromHour: z.number().describe('earliest local hour (0-23) the other person asked for or would accept; 9 if not stated'),
  theirToHour: z.number().describe('latest local hour (1-24) they asked for; 17 if not stated. "mornings" means 12'),
  title: z.string().describe('short calendar title, e.g. "Pricing sync · Acme"'),
  personLabel: z.string().describe('"first last · org", lowercase, ≤ 34 chars'),
  privacyLine: z.string().describe('"<First> wants to meet", ≤ 34 chars'),
  proposedDate: z.string().describe('the date of the time THEY proposed, YYYY-MM-DD, worked out from "Now" ("Wednesday" → the coming Wednesday); \'\' if they named no specific time'),
  proposedTime: z.string().describe('the clock time they proposed exactly as written, 24h HH:MM ("3pm" → 15:00); \'\' if none'),
})
const Reply = z.object({
  a: z.string().describe('reply proposing slot A as the time, warm and short'),
  b: z.string().describe('reply proposing slot B instead'),
  pick: z.string().describe('reply offering every listed slot and asking which works (they pick; nothing is booked yet)'),
})

export async function prepareScheduleCard(threadRowId: string, ask: string, threadText: string) {
  const [t] = await sql<{ userId: string; gmailThreadId: string; subject: string | null; email: string; name: string | null; tz: string }[]>`
    select t.user_id, t.gmail_thread_id, t.subject, u.email, u.name, u.tz from threads t join users u on u.id = t.user_id where t.id = ${threadRowId}`
  if (!t) return
  const meta = await lastMessageMeta(t.userId, t.gmailThreadId)
  if (!meta) return
  const to = meta.from.map(x => x.email).filter(e => e !== t.email.toLowerCase())
  if (!to.length) return
  const sender = meta.from.find(x => x.email !== t.email.toLowerCase())
  const recipient = (sender as { name?: string } | undefined)?.name || to[0]!.split('@')[0]!
  const info = await structured({
    userId: t.userId, model: 'fast',
    system: 'Extract scheduling details from an email thread that asks the user to meet. Be conservative.',
    input: `Now: ${new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'short', timeZone: t.tz }).format(new Date())} (user's zone ${t.tz}).\n<thread>\n${threadText}\n</thread>`,
    schema: Ask, maxTokens: 2000,
  })
  const theirTz = isTz(info.theirTz) ? info.theirTz : t.tz
  const minutes = info.minutes || 30
  const theirs = { tz: theirTz, from: clampHour(info.theirFromHour, 9), to: clampHour(info.theirToHour, 17) }
  // try the user's normal day first, then stretch it (early/late) for far-apart zones
  let slots = await freeSlots(t.userId, { minutes, count: 3, windows: [await workWindow(t.userId, t.tz), theirs] })
  if (slots.length < 2) slots = await freeSlots(t.userId, { minutes, count: 3, days: 10, windows: [{ tz: t.tz, from: 8, to: 22 }, theirs] })
  // they named a time: if it's free, the card accepts it; if it clashes, the reply says so and offers others
  // the date and clock time as written, placed in their zone (or the user's) by code, never by the model:
  // a model-made ISO string once turned "Wednesday 15:00" into 20:30 local
  const asked = /^\d{4}-\d{2}-\d{2}$/.test(info.proposedDate) && /^\d{1,2}:\d{2}$/.test(info.proposedTime) ? zonedTime(info.proposedDate, info.proposedTime, theirTz) : null
  const localHour = asked ? Number(asked.toLocaleString('en-GB', { hour: '2-digit', hour12: false, timeZone: t.tz })) : -1
  const askedOk = !!asked && asked.getTime() > Date.now() && localHour >= 7 && localHour < 21
  const clash = askedOk ? (await sql<{ title: string | null }[]>`
    select title from events where user_id = ${t.userId} and status is distinct from 'cancelled' and coalesce(my_response, 'accepted') <> 'declined'
      and start_at < ${new Date(asked!.getTime() + minutes * 60e3)} and end_at > ${asked}`)[0] : undefined
  if (askedOk && !clash) return acceptProposed(t, to, meta, info, asked!, minutes, threadText, ask)
  if (slots.length < 2) return
  const [A, B] = slots as [Date, Date]
  const both = (d: Date) => theirTz === t.tz ? fmtSlot(d, t.tz) : `${fmtSlot(d, theirTz)} ${cityOf(theirTz)} · ${fmtSlot(d, t.tz)} ${cityOf(t.tz)}`
  const reply = await structured({
    userId: t.userId, effort: 'low',
    system: `You write short email replies proposing a meeting time, in the user's voice. Use the exact times given, in the recipient's time zone first. ≤ 45 words. No signature block. If they proposed a time that doesn't work, say so plainly first (no reason needed), then offer the given slot(s); never imply their time works.`,
    input: `From the user ${t.name ?? ''} <${t.email}> TO ${recipient} (greet ${recipient.split(' ')[0]}, never the user). They asked: ${ask}\n${askedOk && clash ? `Their proposed time ${both(asked!)} does NOT work for the user (busy).\n` : ''}Slot A: ${both(A)}\nSlot B: ${both(B)}${slots[2] ? `\nSlot C: ${both(slots[2])}` : ''}\n\n<thread>\n${threadText}\n</thread>`,
    schema: Reply, maxTokens: 3000,
  })
  const mk = (slot: Date, body: string): PlanStep[] => [
    { kind: 'gmail.send', threadId: t.gmailThreadId, to, subject: meta.subject, body, inReplyTo: meta.messageId || undefined },
    { kind: 'calendar.hold', start: slot.toISOString(), end: new Date(slot.getTime() + (info.minutes || 30) * 60e3).toISOString(), title: info.title, attendees: to },
  ]
  const card: Omit<Card, 'id' | 'createdAt'> = {
    type: 'schedule',
    priority: 65,
    risk: 'low',
    privacyLine: info.privacyLine,
    title: info.personLabel,
    // their time first when it doesn't work: that's the news; the draft offers A, B is one swipe away
    quote: askedOk && clash ? `Their ${fmtSlot(asked!, t.tz)} clashes with ${(clash.title ?? 'a meeting').slice(0, 24)}` : `Offer ${both(A)}`,
    draft: reply.a,
    readback: `to ${to.join(', ')}`,
    primary: { id: 'send', label: `send + invite ${fmtSlot(A, t.tz)}` },
    variants: [{ id: 'b', label: `${fmtSlot(B, t.tz)} instead` }, { id: 'pick', label: 'let them pick' }],
    voiceEditable: true,
    confidence: 0.85,
    personEmail: to[0],
    sources: [{ kind: 'gmail', id: t.gmailThreadId, title: t.subject ?? '' }],
  }
  await upsertCard(t.userId, `thread:${t.gmailThreadId}`, card, mk(A, reply.a), {
    alternatives: [
      { label: `${fmtSlot(B, t.tz)} instead`, text: reply.b, plan: mk(B, reply.b), quote: `Offer ${both(B)}`, readback: `to ${to.join(', ')}`, primaryLabel: `send + invite ${fmtSlot(B, t.tz)}` },
      // they choose: nothing is booked yet, and if they go quiet a nudge is ready (where scheduling usually stalls)
      { label: 'let them pick', text: reply.pick, quote: `${slots.length} times · they choose`, readback: `to ${to.join(', ')} · follows up if quiet`, primaryLabel: 'send',
        plan: [{ kind: 'gmail.send', threadId: t.gmailThreadId, to, subject: meta.subject, body: reply.pick, inReplyTo: meta.messageId || undefined },
          { kind: 'followup.watch', personEmail: to[0]!, what: `a time for ${info.title}`, afterDays: 2, threadId: t.gmailThreadId }] },
    ],
  })
  log.info({ thread: threadRowId, A: A.toISOString(), B: B.toISOString(), theirTz }, 'schedule card prepared')
}

const clampHour = (h: number, d: number) => (Number.isFinite(h) && h >= 0 && h <= 24 ? h : d)

function isTz(tz: string) {
  if (!tz) return false
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true } catch { return false }
}

/** Home hero: the next meeting in the coming hours, with what you owe that person. */
export async function nextMeetingHero(userId: string, tz: string) {
  const [ev] = await sql<EventRow[]>`
    select id, gcal_event_id, title, start_at, end_at, attendees, my_response, organizer, meet_link, status from events
    where user_id = ${userId} and status is distinct from 'cancelled' and my_response is distinct from 'declined'
      and start_at > now() and start_at < now() + interval '6 hours'
    order by start_at limit 1`
  if (!ev?.startAt) return undefined
  const m = Math.round((ev.startAt.getTime() - Date.now()) / 60000)
  const big = m < 60 ? `${m} min` : `${fmtWhen(ev.startAt, tz).split(' ').pop()}`
  const others = ev.attendees.filter(a => !a.self).map(a => a.email)
  const [owe] = others.length ? await sql<{ what: string }[]>`
    select what from commitments where user_id = ${userId} and owner = 'me' and status = 'open'
      and person_email = any(${others}) order by due_at nulls last limit 1` : []
  return { big, label: ev.title ?? 'meeting', sub: owe ? `you owe: ${owe.what}` : undefined, personEmail: others[0] }
}

/** They proposed a time and it's free: accept it, with the invite, in one tap. Other options stay one swipe away. */
async function acceptProposed(
  t: { userId: string; gmailThreadId: string; subject: string | null; email: string; name: string | null; tz: string },
  to: string[], meta: { subject: string; messageId: string }, info: { title: string; personLabel: string; privacyLine: string; theirTz: string },
  at: Date, minutes: number, threadText: string, ask: string,
) {
  const theirTz = isTz(info.theirTz) ? info.theirTz : t.tz
  const when = theirTz === t.tz ? fmtSlot(at, t.tz) : `${fmtSlot(at, theirTz)} ${cityOf(theirTz)} · ${fmtSlot(at, t.tz)} ${cityOf(t.tz)}`
  const r = await structured({
    userId: t.userId, effort: 'low',
    system: `You write a short email reply accepting the time the other person proposed, in the user's voice. Name the time exactly as given. ≤ 35 words. No signature block.`,
    input: `From the user ${t.name ?? ''} <${t.email}> TO ${to[0]} (greet them, never the user). They asked: ${ask}\nAccepting: ${when} (you're free then).\n\n<thread>\n${threadText}\n</thread>`,
    schema: z.object({ text: z.string() }), maxTokens: 1500,
  })
  const plan: PlanStep[] = [
    { kind: 'gmail.send', threadId: t.gmailThreadId, to, subject: meta.subject, body: r.text, inReplyTo: meta.messageId || undefined },
    { kind: 'calendar.hold', start: at.toISOString(), end: new Date(at.getTime() + minutes * 60e3).toISOString(), title: info.title, attendees: to },
  ]
  const card: Omit<Card, 'id' | 'createdAt'> = {
    type: 'schedule', priority: 66, risk: 'low', privacyLine: info.privacyLine, title: info.personLabel,
    quote: `their time: ${when}`, draft: r.text, readback: `to ${to.join(', ')}`, claims: `${fmtSlot(at, t.tz)} (free)`,
    primary: { id: 'send', label: 'accept + invite' }, variants: [], voiceEditable: true, confidence: 0.9, personEmail: to[0],
    sources: [{ kind: 'gmail', id: t.gmailThreadId, title: t.subject ?? '' }],
  }
  await upsertCard(t.userId, `thread:${t.gmailThreadId}`, card, plan)
  log.info({ at: at.toISOString() }, 'schedule card: accepting their time')
}
