import { notionConnected } from '../notion/notion.ts'
import { callNotion } from '../notion/mcp.ts'
import type { Card, PlanStep } from '@wikshi/shared'
import { google } from 'googleapis'
import { sql } from '../db.ts'
import { upsertCard } from '../cards.ts'
import { googleFor } from '../google/oauth.ts'
import { log } from '../log.ts'

// After-meeting pack (plan C6). When a meeting with other people ends, look for
// its notes in Drive (Gemini "Notes by Gemini" docs, or any doc named for the
// meeting) from T+2 to T+60. The Wikshi agent reads them and prepares one card:
// a recap email to the attendees plus the action items as Notion tasks. One tap
// sends the recap and files the tasks; each step is verified.

export interface EndedMeeting { gcalEventId: string; title: string; startAt: Date; endAt: Date; attendees: { email: string; name?: string }[] }

/** Meetings that ended 2–60 minutes ago with other people and have no pack yet. */
export async function endedMeetings(userId: string): Promise<EndedMeeting[]> {
  const rows = await sql<{ gcalEventId: string; title: string | null; startAt: Date; endAt: Date; attendees: { email: string; name?: string; self?: boolean }[] }[]>`
    select gcal_event_id, title, start_at, end_at, attendees from events e
    where e.user_id = ${userId} and e.status is distinct from 'cancelled' and coalesce(e.my_response, 'accepted') <> 'declined'
      and e.end_at < now() - interval '2 minutes' and e.end_at > now() - interval '60 minutes'
      and not exists (select 1 from cards c where c.user_id = e.user_id and c.dedupe_key = 'pack:' || e.gcal_event_id)`
  return rows.map(r => ({ ...r, title: r.title ?? 'Meeting', attendees: r.attendees.filter(a => !a.self) })).filter(r => r.attendees.length)
}

/** The meeting's notes doc in Drive, if one has appeared (Wikshi folder only for the demo account). */
export async function findNotes(userId: string, m: EndedMeeting) {
  // 1. Meet's own notes: "Notes by Gemini" (and transcripts) are attached to the event automatically
  const cal = google.calendar({ version: 'v3', auth: await googleFor(userId) })
  const ev = await cal.events.get({ calendarId: 'primary', eventId: m.gcalEventId }).catch(() => null)
  const atts = (ev?.data.attachments ?? []).filter(a => a.fileId && /document/.test(a.mimeType ?? ''))
  const gemini = atts.find(a => /notes by gemini|gemini|transcript|meeting notes/i.test(a.title ?? '')) ?? atts.find(a => /notes|minutes|recap/i.test(a.title ?? ''))
  if (gemini?.fileId) return { source: 'drive' as const, id: gemini.fileId, name: gemini.title ?? 'meeting notes' }
  // 2. a notes doc named like the meeting; 3. Notion meeting notes
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  const [u] = await sql<{ isDemo: boolean; settings: { driveRoot?: string } }[]>`select is_demo, settings from users where id = ${userId}`
  const scope = u?.isDemo && u.settings?.driveRoot ? ` and '${u.settings.driveRoot}' in parents` : ''
  const title = m.title.replace(/'/g, "\\'")
  const res = await drive.files.list({
    q: `trashed = false and mimeType = 'application/vnd.google-apps.document' and name contains '${title}' and modifiedTime > '${new Date(m.startAt.getTime() - 10 * 60e3).toISOString()}'${scope}`,
    fields: 'files(id,name)', pageSize: 3, orderBy: 'modifiedTime desc',
  })
  if (res.data.files?.[0]) return { source: 'drive' as const, id: res.data.files[0].id!, name: res.data.files[0].name ?? '' }
  return notionMeetingNotes(userId, m)
}

/** Meeting notes the user took in Notion (Notion AI meeting notes or a Meetings database), today, matching the title. */
async function notionMeetingNotes(userId: string, m: EndedMeeting) {
  if (!(await notionConnected(userId))) return null
  const words = m.title.split(/\s+/).filter(w => w.length > 3).slice(0, 3)
  if (!words.length) return null
  const out = await callNotion(userId, 'notion-query-meeting-notes', { filter: { operator: 'and', filters: [
    { property: 'created_time', filter: { operator: 'date_is_within', value: { type: 'relative', value: 'custom', direction: 'past', unit: 'day', count: 1 } } },
    { operator: 'or', filters: words.map(w => ({ property: 'title', filter: { operator: 'string_contains', value: { type: 'exact', value: w } } })) },
  ] } }).catch(() => '')
  const url = out.match(/https:\/\/(?:app|www)\.notion\.(?:com|so)\/[^\s"'<>)]+/)?.[0]
  return url ? { source: 'notion' as const, id: url, name: `${m.title} notes` } : null
}

/** What the user jotted on their glasses during this meeting (a few words each, nobody else recorded). */
export async function jotsFor(userId: string, gcalEventId: string) {
  return (await sql<{ text: string }[]>`select text from jots where user_id = ${userId} and gcal_event_id = ${gcalEventId} order by created_at`).map(j => j.text)
}

export function packTask(m: EndedMeeting, notes: { source: 'drive' | 'notion'; id: string; name: string } | null, jots: string[] = []) {
  const source = notes
    ? notes.source === 'drive' ? `Its notes are in Drive: file ${notes.id} ("${notes.name}"). Read them with read_file.` : `Its notes are in Notion: ${notes.id}. Read them with notion-fetch.`
    : 'There are no notes doc: work from the jots below only.'
  const jotted = jots.length ? `\nThe user jotted these on their glasses during the meeting (their own words; each one is a decision or something they must do, so it outranks the notes, and each becomes a task or a line of the recap):\n${jots.map(j => `- ${j}`).join('\n')}` : ''
  return `The meeting "${m.title}" just ended (with ${m.attendees.map(a => a.name ?? a.email).join(', ')}).
event_id: ${m.gcalEventId}
${source}${jotted}
Then call prepare_followup_pack once:
- recap_email: a short recap in the user's voice to the attendees (what was decided, who does what, by when). ≤ 90 words, no signature.
- tasks: only the action items the USER owns (not other people's), each a short imperative with a due date if one was said. decided: true only if the notes or jots show it was agreed; false for ideas, maybes and "we should look into".
Nothing else.`
}

export async function savePack(userId: string, p: { event_id: string; recap_email: string; tasks: { title: string; due?: string; decided?: boolean }[]; notes_file_id?: string }) {
  const [e] = await sql<{ title: string | null; attendees: { email: string; name?: string; self?: boolean }[] }[]>`
    select title, attendees from events where user_id = ${userId} and gcal_event_id = ${p.event_id}`
  if (!e) return 'unknown event'
  const to = e.attendees.filter(a => !a.self).map(a => a.email)
  const title = e.title ?? 'our meeting'
  // the recap goes to Gmail Drafts, never out from the lens: summaries miss things, and
  // a recap in your name to everyone deserves a read at a keyboard
  const recap: PlanStep = { kind: 'gmail.draft', threadId: '', to, subject: `Recap: ${title}`, body: p.recap_email }
  const notesUrl = p.notes_file_id ? (p.notes_file_id.startsWith('http') ? p.notes_file_id : `https://docs.google.com/document/d/${p.notes_file_id}`) : undefined
  // only what was actually decided becomes a task: "maybe we should…" is not an action item
  const decided = p.tasks.filter(t => t.decided !== false).slice(0, 5)
  const tasks: PlanStep[] = decided.map(t => ({ kind: 'notion.createTask', title: t.title, ...(t.due ? { due: t.due } : {}), ...(notesUrl ? { relationUrl: notesUrl } : {}) }))
  const n = tasks.length
  const list = decided.map(t => `${t.title}${t.due ? ` · ${t.due.slice(5, 10)}` : ''}`).join('\n')
  const card: Omit<Card, 'id' | 'createdAt'> = {
    type: 'followup_pack',
    moment: 'post',
    priority: 88,
    risk: 'low',
    privacyLine: `Follow-up ready · ${title}`,
    title: `${title.toLowerCase()} · follow-up`,
    quote: n ? `your ${n} action item${n === 1 ? '' : 's'}` : 'no action items for you',
    draft: n ? list : 'Nothing for you to do. The recap is ready to check.',
    readback: 'recap → your Gmail Drafts',
    primary: { id: 'do', label: n ? 'file tasks + draft recap' : 'draft recap' },
    variants: [{ id: 'recap', label: 'read recap' }],
    voiceEditable: true,
    confidence: 0.8,
    personEmail: to[0],
    sources: [{ kind: 'calendar', id: p.event_id, title }, ...(p.notes_file_id && !p.notes_file_id.startsWith('http') ? [{ kind: 'drive' as const, id: p.notes_file_id, title: 'meeting notes' }] : [])],
  }
  const id = await upsertCard(userId, `pack:${p.event_id}`, card, [...tasks, recap], {
    alternatives: [{ label: 'read recap', text: p.recap_email, plan: [recap], readback: `draft to ${to.join(', ')}`, primaryLabel: 'draft recap only' }],
  })
  log.info({ event: p.event_id, tasks: n }, 'follow-up pack prepared')
  return id ? `pack ready (${n} tasks)` : 'not saved'
}
