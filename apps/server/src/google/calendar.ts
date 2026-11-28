import { getSettings, minutesOf } from '../settings.ts'
import { google, type calendar_v3 } from 'googleapis'
import { sql } from '../db.ts'
import { googleFor } from './oauth.ts'
import { log } from '../log.ts'

// Calendar: a rolling window (−1 day … +14 days) mirrored into `events`,
// free/busy slot finding, RSVP, holds and moves.

async function client(userId: string) {
  return google.calendar({ version: 'v3', auth: await googleFor(userId) })
}

export interface EventRow {
  id: string
  gcalEventId: string
  title: string | null
  startAt: Date | null
  endAt: Date | null
  attendees: { email: string; name?: string; responseStatus?: string; self?: boolean; organizer?: boolean }[]
  myResponse: string | null
  organizer: string | null
  meetLink: string | null
  status: string | null
}

export async function syncCalendar(userId: string) {
  const cal = await client(userId)
  const timeMin = new Date(Date.now() - 24 * 3600e3).toISOString()
  const timeMax = new Date(Date.now() + 14 * 24 * 3600e3).toISOString()
  const seen: string[] = []
  let pageToken: string | undefined
  do {
    const res = await cal.events.list({
      calendarId: 'primary', timeMin, timeMax, singleEvents: true, orderBy: 'startTime', maxResults: 250,
      ...(pageToken ? { pageToken } : {}),
    })
    for (const e of res.data.items ?? []) {
      if (!e.id) continue
      seen.push(e.id)
      await upsertEvent(userId, e)
    }
    pageToken = res.data.nextPageToken ?? undefined
  } while (pageToken)
  // events that disappeared from the window were cancelled/moved out
  if (seen.length) await sql`update events set status = 'cancelled' where user_id = ${userId} and start_at between ${timeMin} and ${timeMax} and gcal_event_id <> all(${seen})`
  // a cancelled or deleted meeting takes its waiting cards with it (an invite, a move, a brief for it)
  await sql`update cards c set status = 'expired' from events e
    where c.user_id = ${userId} and e.user_id = c.user_id and e.status = 'cancelled' and c.status in ('ready','shown','snoozed')
      and c.dedupe_key in ('rsvp:' || e.gcal_event_id, 'move:' || e.gcal_event_id, 'brief:' || e.gcal_event_id, 'nnotes:' || e.gcal_event_id)`
  return seen.length
}

async function upsertEvent(userId: string, e: calendar_v3.Schema$Event) {
  const start = e.start?.dateTime ?? (e.start?.date ? `${e.start.date}T00:00:00Z` : null)
  const end = e.end?.dateTime ?? (e.end?.date ? `${e.end.date}T00:00:00Z` : null)
  const attendees = (e.attendees ?? []).map(a => ({
    email: (a.email ?? '').toLowerCase(), name: a.displayName ?? undefined,
    responseStatus: a.responseStatus ?? undefined, self: a.self ?? undefined, organizer: a.organizer ?? undefined,
  }))
  const me = attendees.find(a => a.self)
  await sql`
    insert into events (user_id, gcal_event_id, title, start_at, end_at, attendees, my_response, organizer, meet_link, attachments, status, updated_at)
    values (${userId}, ${e.id!}, ${e.summary ?? null}, ${start}, ${end}, ${sql.json(attendees as never)}, ${me?.responseStatus ?? null},
            ${e.organizer?.email?.toLowerCase() ?? null}, ${e.hangoutLink ?? null}, ${sql.json((e.attachments ?? []) as never)}, ${e.status ?? null}, now())
    on conflict (user_id, gcal_event_id) do update set
      title = excluded.title, start_at = excluded.start_at, end_at = excluded.end_at, attendees = excluded.attendees,
      my_response = excluded.my_response, organizer = excluded.organizer, meet_link = excluded.meet_link,
      attachments = excluded.attachments, status = excluded.status, updated_at = now()`
}

export async function upcoming(userId: string, hours = 24) {
  return sql<EventRow[]>`
    select id, gcal_event_id, title, start_at, end_at, attendees, my_response, organizer, meet_link, status from events
    where user_id = ${userId} and status is distinct from 'cancelled'
      and end_at > now() and start_at < now() + make_interval(hours => ${hours})
    order by start_at`
}

/** A window of acceptable local hours for one participant. */
export interface HoursWindow { tz: string; from: number; to: number }

/**
 * Free slots of `minutes` for the user that fall inside EVERY window (e.g. the
 * user's 08–21 and the other person's 09–12 "mornings"), on weekdays in both
 * zones, at least 2h out, spread one per day.
 */
export async function freeSlots(userId: string, opts: { minutes: number; days?: number; windows: HoursWindow[]; count?: number; with?: string[]; from?: Date }) {
  const cal = await client(userId)
  const st = await getSettings(userId)
  const days = opts.days ?? 7
  // a named day ("Tuesday") searches from its start; otherwise from now
  const from = Math.max(Date.now() + 2 * 3600e3, opts.from?.getTime() ?? 0)
  const timeMax = new Date((opts.from?.getTime() ?? Date.now()) + days * 24 * 3600e3)
  // colleagues' calendars too (works inside a Workspace domain, or when they share free/busy)
  const others = (opts.with ?? []).map(e => e.toLowerCase())
  const fb = await cal.freebusy.query({ requestBody: { timeMin: new Date(from).toISOString(), timeMax: timeMax.toISOString(), items: [{ id: 'primary' }, ...others.map(id => ({ id }))] } })
  const pad = st.bufferMin * 60e3
  const busy = Object.entries(fb.data.calendars ?? {}).filter(([id, c]) => id === 'primary' || (others.includes(id.toLowerCase()) && !c.errors?.length))
    .flatMap(([id, c]) => (c.busy ?? []).map(b => [new Date(b.start!).getTime() - (id === 'primary' ? pad : 0), new Date(b.end!).getTime() + (id === 'primary' ? pad : 0)] as const))
  const workDays = new Set(st.workDays.map(d => d.slice(0, 3).toLowerCase()))
  const step = 30 * 60e3
  const dur = opts.minutes * 60e3
  const minutesIn = (ms: number, tz: string) => {
    const [h, m] = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: tz }).format(ms).split(':').map(Number)
    return (h! % 24) * 60 + m!
  }
  const day = (ms: number, tz: string) => new Intl.DateTimeFormat('en-GB', { weekday: 'short', timeZone: tz }).format(ms).toLowerCase()
  // the user's own work days (settings); other people: weekdays
  const weekday = (ms: number, tz: string, mine: boolean) => (mine ? workDays.has(day(ms, tz)) : !['sat', 'sun'].includes(day(ms, tz)))
  const out: Date[] = []
  const usedDays = new Set<string>()
  const homeTz = opts.windows[0]?.tz ?? 'UTC'
  for (let t = Math.ceil(from / step) * step; t < timeMax.getTime() && out.length < (opts.count ?? 3); t += step) {
    const fits = opts.windows.every((w, i) => {
      const s0 = minutesIn(t, w.tz)
      const e0 = s0 + opts.minutes
      return weekday(t, w.tz, i === 0) && s0 >= w.from * 60 && e0 <= w.to * 60
    })
    if (!fits || busy.some(([s, e]) => t < e && t + dur > s)) continue
    const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: homeTz }).format(t)
    if (usedDays.has(dayKey)) continue
    usedDays.add(dayKey)
    out.push(new Date(t))
  }
  return out
}

/** Which of these people's calendars Wikshi can see (free/busy shared or same domain). */
export async function canSeeFreeBusy(userId: string, emails: string[]) {
  if (!emails.length) return []
  const cal = await client(userId)
  const fb = await cal.freebusy.query({ requestBody: { timeMin: new Date().toISOString(), timeMax: new Date(Date.now() + 3600e3).toISOString(), items: emails.map(id => ({ id })) } })
  return Object.entries(fb.data.calendars ?? {}).filter(([, c]) => !c.errors?.length).map(([id]) => id.toLowerCase())
}

/** The user's working hours (settings) as a window in their time zone. */
export async function workWindow(userId: string, tz: string): Promise<HoursWindow> {
  const st = await getSettings(userId)
  return { tz, from: (minutesOf(st.workFrom) ?? 9 * 60) / 60, to: (minutesOf(st.workTo) ?? 19 * 60) / 60 }
}

export function fmtSlot(d: Date, tz: string) {
  return new Intl.DateTimeFormat('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: tz }).format(d)
}
export function cityOf(tz: string) {
  return (tz.split('/').pop() ?? tz).replace(/_/g, ' ')
}

export async function rsvp(userId: string, eventId: string, response: 'accepted' | 'declined' | 'tentative', note?: string) {
  const cal = await client(userId)
  const ev = (await cal.events.get({ calendarId: 'primary', eventId })).data
  // a note rides on the reply ("accept, but I'll join 10 minutes late"): the organiser sees it next to your answer
  const attendees = (ev.attendees ?? []).map(a => (a.self ? { ...a, responseStatus: response, ...(note ? { comment: note } : {}) } : a))
  await cal.events.patch({ calendarId: 'primary', eventId, sendUpdates: 'all', requestBody: { attendees } })
  const check = (await cal.events.get({ calendarId: 'primary', eventId })).data
  const me = (check.attendees ?? []).find(a => a.self)
  return me?.responseStatus === response && (!note || me?.comment === note)
}

export async function hold(userId: string, h: { start: string; end: string; title: string; attendees: string[]; meet?: boolean }) {
  const cal = await client(userId)
  // every meeting Wikshi books with other people gets a Google Meet link unless the card said otherwise
  const meet = h.meet ?? (h.attendees.length > 0 && (await getSettings(userId)).meetByDefault)
  const res = await cal.events.insert({
    calendarId: 'primary', sendUpdates: 'all', ...(meet ? { conferenceDataVersion: 1 } : {}),
    requestBody: { summary: h.title, start: { dateTime: h.start }, end: { dateTime: h.end }, attendees: h.attendees.map(email => ({ email })),
      ...(meet ? { conferenceData: { createRequest: { requestId: `wk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, conferenceSolutionKey: { type: 'hangoutsMeet' } } } } : {}) },
  })
  const id = res.data.id!
  const check = (await cal.events.get({ calendarId: 'primary', eventId: id })).data
  return { id, verified: check.status !== 'cancelled' && check.start?.dateTime != null }
}

export async function move(userId: string, eventId: string, start: string, end: string, notify: boolean) {
  const cal = await client(userId)
  await cal.events.patch({ calendarId: 'primary', eventId, sendUpdates: notify ? 'all' : 'none', requestBody: { start: { dateTime: start }, end: { dateTime: end } } })
  const check = (await cal.events.get({ calendarId: 'primary', eventId })).data
  return new Date(check.start?.dateTime ?? 0).getTime() === new Date(start).getTime()
}

export async function deleteEvent(userId: string, eventId: string) {
  const cal = await client(userId)
  await cal.events.delete({ calendarId: 'primary', eventId, sendUpdates: 'all' })
  log.info({ eventId }, 'event deleted (undo)')
}

/** "2026-11-25" + "15:00" in a time zone → the instant. */
export function zonedTime(date: string, time: string, tz: string) {
  const [h, m] = time.split(':').map(Number) as [number, number]
  const guess = new Date(`${date}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`)
  // the zone's offset at that moment: format the UTC guess in the zone and measure the difference
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(guess)
  const get = (k: string) => Number(parts.find(p => p.type === k)?.value)
  const asIfUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'))
  return new Date(guess.getTime() - (asIfUtc - guess.getTime()))
}
