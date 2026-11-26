import { getSettings, inQuietHours, minutesOf } from '../settings.ts'
import type { Card, PlanStep } from '@wikshi/shared'
import { sql } from '../db.ts'
import { upsertCard, screenActions } from '../cards.ts'
import { onDeviceReady } from '../ws/hub.ts'
import { fmtSlot } from '../google/calendar.ts'
import { fileMeta, searchFiles } from '../google/drive.ts'
import { driveChanges } from '../google/workspace.ts'
import { google } from 'googleapis'
import { googleFor } from '../google/oauth.ts'
import { callNotion } from '../notion/mcp.ts'
import { notionConnected } from '../notion/notion.ts'
import { log } from '../log.ts'

// Before-meeting briefs (plan C5). Ten minutes before a meeting with other
// people, the lens shows what it's about, what they want from you, what you
// owe each other and the doc to have open; one swipe sends "running late".
// The Wikshi agent does the research ahead of time (from T-15), so opening
// the brief never waits on a model.

export const DEFAULT_BUDGET = 3 // takeovers per day (C22); the user's own number lives in settings
const leadOf = async (userId: string) => {
  const show = (await getSettings(userId)).briefLeadMin // take over the lens from here
  return { show, lead: show + 4 } // and start preparing a few minutes earlier
}

/** May a card take over this user's lens right now? Budget, quiet hours, kinds, VIPs (settings). */
/** True while a timed calendar event is running (all-day blocks and declined invites don't count). */
export async function inMeeting(userId: string) {
  const [e] = await sql<{ title: string | null }[]>`
    select title from events where user_id = ${userId} and status is distinct from 'cancelled' and coalesce(my_response, 'accepted') <> 'declined'
      and start_at <= now() and end_at > now() and end_at - start_at < interval '8 hours' limit 1`
  return !!e
}

export async function mayInterrupt(userId: string, kind: string, from?: string | null) {
  const s = await getSettings(userId)
  const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId}`
  if (from && s.quietSenders.map(v => v.toLowerCase()).includes(from.toLowerCase())) return false // the user quieted them
  const vip = !!from && s.vips.map(v => v.toLowerCase()).includes(from.toLowerCase())
  if (!vip && !s.takeoverKinds.includes(kind)) return false
  if (!vip && inQuietHours(s, u?.tz ?? 'UTC')) return false
  // in a meeting right now: nothing takes over the lens, not even a VIP. It waits on Home.
  if (await inMeeting(userId)) return false
  const [b] = await sql<{ used: number }[]>`select coalesce(interruptions_used, 0) as used from budget where user_id = ${userId} and day = current_date`
  return vip || (b?.used ?? 0) < s.interruptBudget
}

export interface DueMeeting { id: string; gcalEventId: string; title: string; startAt: Date; attendees: { email: string; name?: string }[] }

/** Meetings with other people starting soon that have no brief yet. */
export async function dueBriefs(userId: string): Promise<DueMeeting[]> {
  const { lead: LEAD_MIN } = await leadOf(userId)
  const rows = await sql<{ id: string; gcalEventId: string; title: string | null; startAt: Date; attendees: { email: string; name?: string; self?: boolean; responseStatus?: string }[]; myResponse: string | null }[]>`
    select e.id, e.gcal_event_id, e.title, e.start_at, e.attendees, e.my_response from events e
    where e.user_id = ${userId} and e.status is distinct from 'cancelled'
      and e.start_at > now() + interval '2 minutes' and e.start_at < now() + make_interval(mins => ${LEAD_MIN})
      and coalesce(e.my_response, 'accepted') <> 'declined'
      and not exists (select 1 from cards c where c.user_id = e.user_id and c.dedupe_key = 'brief:' || e.gcal_event_id)`
  return rows
    .map(r => ({ ...r, title: r.title ?? 'Meeting', attendees: r.attendees.filter(a => !a.self) }))
    .filter(r => r.attendees.length > 0)
}

/**
 * The meeting's document and what changed in it since you last met these people, found here
 * rather than left to the model: the deck or doc attached to the invite or named in it
 * ("Deck: Launch deck v7"), else the newest doc whose name matches the meeting.
 */
export async function briefDoc(userId: string, m: DueMeeting): Promise<string> {
  const cal = google.calendar({ version: 'v3', auth: await googleFor(userId) })
  const ev = (await cal.events.get({ calendarId: 'primary', eventId: m.gcalEventId }).catch(() => null))?.data
  const DOCS = /document|presentation|spreadsheet/
  const att = ev?.attachments?.find(a => a.fileId && DOCS.test(a.mimeType ?? ''))
  let file = att ? { id: att.fileId!, name: att.title ?? '' } : null
  if (!file) {
    const named = /(?:deck|doc|agenda|slides|notes)\s*:\s*([^\n.]{3,60})/i.exec(ev?.description ?? '')?.[1]?.trim()
    for (const q of [named, m.title].filter(Boolean) as string[]) {
      const hit = (await searchFiles(userId, q, 6).catch(() => [])).find(f => DOCS.test(f.mimeType) && (!named || q !== named || f.name.toLowerCase() === named.toLowerCase()))
      if (hit) { file = { id: hit.id, name: hit.name }; break }
    }
  }
  const notion = await notionFor(userId, m).catch(() => '')
  if (!file) return notion
  // since the last meeting with any of these people (else a day)
  const emails = m.attendees.map(a => a.email.toLowerCase())
  const [prev] = await sql<{ endAt: Date }[]>`select end_at from events where user_id = ${userId} and end_at < now() and end_at > now() - interval '30 days'
    and gcal_event_id <> ${m.gcalEventId} and exists (select 1 from jsonb_array_elements(attendees) a where lower(a->>'email') = any(${emails})) order by end_at desc limit 1`
  const since = prev?.endAt ?? new Date(Date.now() - 86400e3)
  const changed = await driveChanges(userId, file.id, since).catch(() => '')
  return `The meeting's document: ${file.name} (file id ${file.id}).${changed ? `\nWhat changed in it since you last met them:\n${changed}` : ''}${notion ? `\n${notion}` : ''}`
}

/** Notion pages that mention the people in the meeting (their deal, their project), for the brief's open item. */
async function notionFor(userId: string, m: DueMeeting) {
  if (!(await notionConnected(userId).catch(() => false))) return ''
  const names = [...new Set(m.attendees.map(a => (a.name ?? a.email.split('@')[0]!).split(/[\s.]+/)[0]!).filter(n => n.length > 2))].slice(0, 3)
  const pages: string[] = []
  const seen = new Set<string>()
  for (const n of names) {
    const r = JSON.parse(await callNotion(userId, 'notion-search', { query: n, page_size: 3 })) as { results?: { id: string; title: string; url?: string; type?: string }[] }
    for (const hit of (r.results ?? []).filter(x => x.type !== 'database').slice(0, 2)) {
      if (seen.has(hit.id)) continue
      seen.add(hit.id)
      const body = await callNotion(userId, 'notion-fetch', { id: hit.url ?? hit.id }).catch(() => '')
      if (new RegExp(`\\b${n}\\b`, 'i').test(body)) pages.push(`<notion page="${hit.title}">\n${body.replace(/\s+/g, ' ').slice(0, 1200)}\n</notion>`)
    }
  }
  return pages.length ? `Notion pages that mention them (for notion_open: the open item there, if any):\n${pages.slice(0, 3).join('\n')}` : ''
}

/** The research task the agent gets for one meeting. */
export function briefTask(m: DueMeeting, tz: string, doc = '') {
  const who = m.attendees.map(a => `${a.name ?? ''} <${a.email}>`.trim()).join(', ')
  return `Prepare the before-meeting brief for this meeting, starting ${fmtSlot(m.startAt, tz)}:
event_id: ${m.gcalEventId}
title: ${m.title}
with: ${who}
${doc ? `${doc}\nUse it: doc_file_id is that file, and doc_changed says what changed in a few words (moved, added, removed), if anything did.\n` : ''}
Research quickly (a few tool calls, in parallel where you can): recent email with these people (search_email by their address), open promises both ways with these people only (in your briefing or search; someone not in this meeting doesn't belong in its brief), the document most relevant to this meeting (search_drive, or the deck named in the invite; Notion's search and fetch if connected), and what changed in that document since you last met them (what_changed) so the brief can say "deck: hiring plan moved to the appendix, 10:12".
Then call prepare_meeting_brief exactly once, with doc_file_id set to that document, doc_changed when what_changed found edits, and notion_open when a Notion page about them or their deal has an open item. Keep every field short: this is read on a glasses lens in a corridor. Don't record or prepare anything else.`
}

export interface BriefInput {
  event_id: string
  why: string
  they_want: string
  last_contact: string
  promises: string
  doc_file_id?: string
  doc_changed?: string
  notion_open?: string
}

/** Turns the agent's research into a brief card (page 1, page 2, running-late note). */
export async function saveBrief(userId: string, b: BriefInput) {
  const [e] = await sql<{ title: string | null; startAt: Date; attendees: { email: string; name?: string; self?: boolean }[] }[]>`
    select title, start_at, attendees from events where user_id = ${userId} and gcal_event_id = ${b.event_id}`
  if (!e) return 'unknown event'
  const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId}`
  const tz = u?.tz ?? 'UTC'
  // names from the invite, else from mail we've seen, else the address
  const known = new Map((await sql<{ email: string; name: string }[]>`
    select email, name from people where user_id = ${userId} and name is not null`).map(p => [p.email.toLowerCase(), p.name]))
  const others = e.attendees.filter(a => !a.self).map(a => ({ ...a, name: a.name ?? known.get(a.email.toLowerCase()) }))
  const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1)
  const first = (a: { email: string; name?: string }) => cap((a.name ?? a.email.split('@')[0]!).split(/[\s.]+/)[0]!)
  const names = others.map(first).join(', ')
  const doc = b.doc_file_id ? await fileMeta(userId, b.doc_file_id).catch(() => null) : null
  // the glance is three lines: what's open between you, the last contact, the doc to have open.
  // The model's reading of why it matters is context, one swipe away, and marked as its view
  // the doc line says what changed in it since you last met (from what_changed), when anything did
  const docLine = doc ? `${/presentation/.test(doc.mimeType ?? '') ? 'Deck' : 'Doc'}: ${doc.name}${b.doc_changed ? ` · ${b.doc_changed.replace(/^(deck|doc|slides?)\s*:\s*/i, '')}` : ''}` : ''
  const glance = [b.promises ? `Open: ${b.promises}` : 'Open: nothing between you', `Last: ${b.last_contact}`, b.notion_open ? `Notion: ${b.notion_open}` : '', docLine].filter(Boolean).join('\n')
  const page2 = [`Why (Wikshi's read): ${b.why}`, `They want: ${b.they_want}`].join('\n')
  const lateText = `Hi ${others.length === 1 ? first(others[0]!) : 'all'}, running about 5 minutes late for ${e.title ?? 'our meeting'}. Sorry, see you shortly.`
  const late: PlanStep[] = [{ kind: 'gmail.send', threadId: '', to: others.map(a => a.email), subject: `Running 5 min late: ${e.title ?? 'meeting'}`, body: lateText }]
  const card: Omit<Card, 'id' | 'createdAt'> = {
    type: 'brief',
    moment: 'pre',
    priority: 98,
    risk: 'low',
    privacyLine: `${e.title ?? 'Meeting'} soon`,
    title: `${(e.title ?? 'meeting').toLowerCase()} · ${fmtSlot(e.startAt, tz).toLowerCase()}`,
    quote: b.they_want,
    draft: glance,
    readback: `with ${names} · Conversate can take the room`,
    primary: { id: 'ok', label: 'got it' },
    variants: [{ id: 'more', label: 'why' }, { id: 'late', label: 'running late' }],
    voiceEditable: false,
    confidence: 0.9,
    personEmail: others[0]?.email,
    sources: [{ kind: 'calendar', id: b.event_id, title: e.title ?? '' }, ...(doc ? [{ kind: 'drive' as const, id: doc.id, title: doc.name }] : [])],
  }
  const id = await upsertCard(userId, `brief:${b.event_id}`, card, [], {
    alternatives: [
      { label: 'why', text: page2, plan: [], primaryLabel: 'got it' },
      { label: 'running late', text: lateText, plan: late, readback: `to ${others.map(a => a.email).join(', ')}`, primaryLabel: 'send' },
    ],
    startAt: e.startAt.toISOString(),
  })
  log.info({ event: b.event_id, doc: doc?.name }, 'brief prepared')
  return id ? `brief ready (card ${id})` : 'brief not saved'
}

/** From T-11 a ready brief takes over the lens, within the day's interruption budget. */
export async function showDueBriefs(userId: string) {
  const { show: SHOW_MIN } = await leadOf(userId)
  const due = await sql<{ id: string }[]>`
    select c.id from cards c where c.user_id = ${userId} and c.type = 'brief' and c.status = 'ready'
      and (c.payload->'extra'->>'startAt')::timestamptz < now() + make_interval(mins => ${SHOW_MIN})`
  if (!due.length) return
  for (const c of due) {
    if (!(await mayInterrupt(userId, 'brief'))) { log.info({ userId }, 'not now (budget, quiet hours or settings): brief stays in the queue'); return }
    const shown = await screenActions.takeover(userId, c.id)
    if (!shown) return // not on Home anywhere: it waits at the top of the queue
    await sql`insert into budget (user_id, day, interruptions_used) values (${userId}, current_date, 1)
      on conflict (user_id, day) do update set interruptions_used = budget.interruptions_used + 1`
    log.info({ card: c.id }, 'brief took over the lens')
  }
}

/** A brief is stale once the meeting is well underway. */
export async function expireBriefs(userId: string) {
  await sql`update cards set status = 'expired' where user_id = ${userId} and type = 'brief' and status in ('ready','shown')
    and (payload->'extra'->>'startAt')::timestamptz < now() - interval '15 minutes'`
}

// Opening the app inside a moment shows its brief first (the moment owns
// Home): a meeting brief from T-11, else the morning brief before noon, else
// the end-of-day wrap after 18:00. Not an interruption: the user just looked,
// so no budget is used.
onDeviceReady(conn => {
  if (!conn.userId) return
  const userId = conn.userId
  setTimeout(async () => {
    const { show: SHOW_MIN } = await leadOf(userId)
    const [pre] = await sql<{ id: string }[]>`
      select id from cards where user_id = ${userId} and type = 'brief' and status in ('ready','shown') and dedupe_key like 'brief:%'
        and (payload->'extra'->>'startAt')::timestamptz between now() - interval '5 minutes' and now() + make_interval(mins => ${SHOW_MIN})
      order by (payload->'extra'->>'startAt') limit 1`
    const id = pre?.id ?? (await liveDayBrief(userId))
    if (id) await screenActions.takeover(userId, id)
  }, 1500) // after Home has been sent
})

// ---- morning brief and end-of-day wrap (plan §4) -------------------------------------
export type DayKind = 'morning' | 'eod'

function local(tz: string, d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(d).map(x => [x.type, x.value]))
  return { day: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) }
}
/** The user's morning and end-of-day times (settings), in minutes after midnight. */
async function dayWindows(userId: string) {
  const s = await getSettings(userId)
  const morning = minutesOf(s.morningAt) ?? 7 * 60 + 30
  return { MORNING_FROM: morning, MORNING_UNTIL: 12 * 60, EOD_FROM: minutesOf(s.eodAt) ?? 18 * 60 }
}

/** Which day brief is due now and not made yet ('morning' from 05:00, 'eod' from 18:00, local). */
export async function dayBriefDue(userId: string): Promise<{ kind: DayKind; day: string; tz: string } | null> {
  const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId}`
  const tz = u?.tz ?? 'UTC'
  const { day, minutes } = local(tz)
  const { MORNING_FROM, MORNING_UNTIL, EOD_FROM } = await dayWindows(userId)
  const kind: DayKind | null = minutes >= EOD_FROM ? 'eod' : minutes >= MORNING_FROM && minutes < MORNING_UNTIL ? 'morning' : null
  if (!kind) return null
  const [have] = await sql`select 1 from cards where user_id = ${userId} and dedupe_key = ${`${kind}:${day}`}`
  return have ? null : { kind, day, tz }
}

/** The day brief to show on open, if its window is live and it hasn't been dealt with. */
async function liveDayBrief(userId: string) {
  const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId}`
  const { day, minutes } = local(u?.tz ?? 'UTC')
  const { MORNING_FROM, MORNING_UNTIL, EOD_FROM } = await dayWindows(userId)
  const kind = minutes >= EOD_FROM ? 'eod' : minutes >= MORNING_FROM && minutes < MORNING_UNTIL ? 'morning' : null
  if (!kind) return undefined
  const [c] = await sql<{ id: string }[]>`select id from cards where user_id = ${userId} and dedupe_key = ${`${kind}:${day}`} and status in ('ready','shown')`
  return c?.id
}

export async function dayTask(kind: DayKind, userId: string, tz: string) {
  const [m] = await sql<{ decisions: number; sentUnedited: number; sentEdited: number; minutesSavedEst: number }[]>`
    select decisions, sent_unedited, sent_edited, minutes_saved_est from metrics_daily where user_id = ${userId} and day = current_date`
  const [q] = await sql<{ n: number }[]>`select count(*)::int as n from cards where user_id = ${userId} and status in ('ready','shown') and type <> 'brief'`
  return kind === 'morning'
    ? `Write the user's morning brief (${new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeZone: tz }).format(new Date())}).
Use your briefing (calendar, promises, recent mail) and calendar_events for today if needed. ${q?.n ?? 0} decisions are waiting in the queue.
Three short lines: 1) the first meeting that matters and when, 2) the single most important thing waiting on them, 3) a conflict, deadline or promise due today (or the next one).
Use the facts in <context>; look up anything missing with your tools. Never write that something wasn't checked: check it, or leave it out.
Then call prepare_day_brief once with kind "morning". Nothing else.`
    : `Write the user's end-of-day wrap (${new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeZone: tz }).format(new Date())}).
Today: ${m?.decisions ?? 0} decisions on the glasses, ${(m?.sentUnedited ?? 0) + (m?.sentEdited ?? 0)} replies sent, about ${m?.minutesSavedEst ?? 0} minutes saved. ${q?.n ?? 0} decisions still waiting.
Three short lines: 1) what's still open (promises you owe, replies pending), 2) tomorrow's first meeting, 3) today's numbers.
Use the facts in <context> (promises, calendar); look up anything missing with your tools (calendar_events with hours 36 for tomorrow). Never write that something wasn't checked: check it, or leave it out.
Then call prepare_day_brief once with kind "eod". Nothing else.`
}

export async function saveDayBrief(userId: string, b: { kind: DayKind; headline: string; lines: string[] }) {
  const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId}`
  const { day } = local(u?.tz ?? 'UTC')
  const [lead, ...rest] = b.lines.map(l => l.trim()).filter(Boolean)
  const card: Omit<Card, 'id' | 'createdAt'> = {
    type: 'brief',
    moment: b.kind,
    priority: b.kind === 'morning' ? 97 : 90,
    risk: 'low',
    privacyLine: b.kind === 'morning' ? 'Your morning brief' : 'Your day, wrapped',
    title: b.kind === 'morning' ? `morning brief · ${day.slice(5)}` : `end of day · ${day.slice(5)}`,
    quote: b.headline,
    draft: [lead, ...rest].join('  '),
    readback: b.kind === 'morning' ? 'tap to start your queue' : 'tap to close the day',
    primary: { id: 'ok', label: b.kind === 'morning' ? 'start queue' : 'done for today' },
    variants: [],
    voiceEditable: false,
    confidence: 0.9,
    sources: [],
  }
  const id = await upsertCard(userId, `${b.kind}:${day}`, card, [], {})
  log.info({ kind: b.kind, day }, 'day brief prepared')
  return id ? 'day brief ready' : 'not saved'
}

/** Shows a fresh day brief once on Home (within the interruption budget). */
export async function showDayBrief(userId: string) {
  const id = await liveDayBrief(userId)
  if (!id) return
  const [c] = await sql<{ status: string }[]>`select status from cards where id = ${id}`
  if (c?.status !== 'ready') return // already seen
  if (!(await mayInterrupt(userId, 'brief'))) return
  if (!(await screenActions.takeover(userId, id))) return
  await sql`insert into budget (user_id, day, interruptions_used) values (${userId}, current_date, 1)
    on conflict (user_id, day) do update set interruptions_used = budget.interruptions_used + 1`
}

/** Yesterday's day briefs are history. */
export async function expireDayBriefs(userId: string) {
  const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId}`
  const { day, minutes } = local(u?.tz ?? 'UTC')
  const { MORNING_UNTIL } = await dayWindows(userId)
  await sql`update cards set status = 'expired' where user_id = ${userId} and type = 'brief' and status in ('ready','shown')
    and ((dedupe_key like 'morning:%' and (dedupe_key <> ${`morning:${day}`} or ${minutes} >= ${MORNING_UNTIL}))
      or (dedupe_key like 'eod:%' and dedupe_key <> ${`eod:${day}`}))`
}
