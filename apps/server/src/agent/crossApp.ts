import type { PlanStep } from '@wikshi/shared'
import { sql } from '../db.ts'
import { getSettings } from '../settings.ts'
import { fmtSlot } from '../google/calendar.ts'
import { fileMeta } from '../google/drive.ts'
import { findPage } from '../notion/notion.ts'
import { taskHomeOf, planRowChange } from '../notion/notion.ts'
import { planSheetChange, listAttachments } from '../google/workspace.ts'

// One job across apps, one tap: "send Raj the deck, hold Thursday with him,
// add a task to review his notes". The agent names the steps; this turns each
// into checked plan steps plus one short lens line, and refuses anything it
// can't stand behind (a bad address, an unknown page, a time in the past).
// The plan engine runs them in order, verifies each against the real API and
// resumes from the failed step on retry.

import { buildForward } from '../google/more.ts'

export interface XStep {
  do: 'email' | 'reply' | 'forward' | 'meeting' | 'task' | 'notion_note' | 'doc' | 'share' | 'attach' | 'sheet_row' | 'sheet_update' | 'notion_update' | 'save_file' | 'follow_up' | 'reminder'
  to?: string[]; subject?: string; body?: string; thread_id?: string
  title?: string; start?: string; end?: string; attendees?: string[]
  due?: string; assignee?: string; page?: string; text?: string
  file_id?: string; event_id?: string; tab?: string; row?: string[]
  after_days?: number; at?: string
  /** sheet_update / notion_update: column or property → new value; row = text identifying the row */
  values?: Record<string, string>; match?: string; database?: string; folder?: string; name?: string
}

interface Built { app: string; line: string; plan: PlanStep[]; people: string[]; external: boolean; /** the full words, shown after the steps (the email body) */ detail?: string }

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const first = (e: string) => e.split('@')[0]!
const short = (s: string, n = 34) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const need = <T>(v: T | undefined | null | '', what: string): T => { if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) throw new Error(`a step is missing ${what}`); return v as T }
const emails = (list: string[] | undefined, what: string) => {
  const l = need(list, what).map(e => e.trim().toLowerCase())
  const bad = l.filter(e => !EMAIL.test(e))
  if (bad.length) throw new Error(`not an email address: ${bad.join(', ')} (use find_contact)`)
  return l
}
const time = (iso: string | undefined, what: string) => {
  const d = new Date(need(iso, what))
  if (Number.isNaN(d.getTime())) throw new Error(`${what} is not an ISO time`)
  return d
}

/** "Thu 26 Nov" for an ISO date (date-only means that calendar day) */
const dueDay = (iso: string, tz: string) => {
  const d = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? new Date(`${iso}T12:00:00Z`) : new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: /^\d{4}-\d{2}-\d{2}$/.test(iso) ? 'UTC' : tz })
}

export async function buildCrossApp(userId: string, steps: XStep[]): Promise<Built[]> {
  const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId}`
  const tz = u?.tz ?? 'UTC'
  const st = await getSettings(userId)
  const out: Built[] = []
  let docInPlan = false
  let mailInPlan = false
  for (const s of steps) {
    switch (s.do) {
      case 'email': {
        const to = emails(s.to, 'to')
        const body = need(s.body, 'the email body')
        const f = s.file_id ? await fileMeta(userId, s.file_id).catch(() => { throw new Error('unknown file_id on the email step: search_drive first') }) : null
        const driveFiles = f ? [{ fileId: f.id, name: /vnd\.google-apps/.test(f.mimeType) ? `${f.name}.pdf` : f.name }] : []
        out.push({ app: 'Gmail', line: `email ${to.map(first).join(', ')}: ${short(s.subject ?? body, 28)}${f ? ` + ${short(driveFiles[0]!.name, 20)}` : ''}`, plan: [{ kind: 'gmail.send', threadId: '', to, subject: need(s.subject, 'subject'), body, ...(f ? { driveFiles } : {}) }], people: to, external: true, detail: `Email to ${to.map(first).join(', ')}: ${body.replace(/\s*\n\s*/g, ' ')}` })
        mailInPlan = true
        break
      }
      case 'forward': {
        const to = emails(s.to, 'to')
        const id = need(s.thread_id, 'thread_id')
        const [t] = await sql<{ gmailThreadId: string }[]>`select gmail_thread_id from threads where user_id = ${userId} and (gmail_thread_id = ${id} or id::text = ${id}) limit 1`
        const fw = await buildForward(userId, t?.gmailThreadId ?? id, { to, note: s.text })
        out.push({ app: 'Gmail', line: `forward ${short(fw.subject, 22)} to ${to.map(first).join(', ')}${fw.files.length ? ` + ${fw.files.length} file${fw.files.length === 1 ? '' : 's'}` : ''}`, plan: [fw.step], people: to, external: true, ...(s.text ? { detail: `Note to ${to.map(first).join(', ')}: ${s.text}` } : {}) })
        mailInPlan = true
        break
      }
      case 'reply': {
        const id = need(s.thread_id, 'thread_id')
        const [t] = await sql<{ gmailThreadId: string; subject: string | null; lastFrom: string | null }[]>`
          select gmail_thread_id, subject, last_from from threads where user_id = ${userId} and (gmail_thread_id = ${id} or id::text = ${id}) limit 1`
        if (!t) throw new Error('unknown thread id: search_email first')
        const to = s.to?.length ? emails(s.to, 'to') : [(t.lastFrom ?? '').match(/<([^>]+)>/)?.[1] ?? (t.lastFrom ?? '')].filter(e => EMAIL.test(e))
        if (!to.length) throw new Error('could not tell who to reply to: pass to')
        out.push({ app: 'Gmail', line: `reply to ${to.map(first).join(', ')}: ${short(need(s.body, 'the reply body'), 26)}`, plan: [{ kind: 'gmail.send', threadId: t.gmailThreadId, to, subject: t.subject ?? '', body: s.body! }], people: to, external: true, detail: `Reply to ${to.map(first).join(', ')}: ${s.body!.replace(/\s*\n\s*/g, ' ')}` })
        mailInPlan = true
        break
      }
      case 'meeting': {
        const start = time(s.start, 'meeting start')
        if (start.getTime() < Date.now()) throw new Error('that meeting time has passed')
        const end = s.end ? time(s.end, 'meeting end') : new Date(start.getTime() + st.meetingMin * 60_000)
        const attendees = s.attendees?.length ? emails(s.attendees, 'attendees') : []
        const title = need(s.title, 'meeting title')
        out.push({ app: 'Calendar', line: `${Math.round((end.getTime() - start.getTime()) / 60_000)} min · ${fmtSlot(start, tz)} · ${attendees.length ? `invite ${attendees.map(first).join(', ')}` : 'just you'}`, plan: [{ kind: 'calendar.hold', start: start.toISOString(), end: end.toISOString(), title, attendees }], people: attendees, external: attendees.length > 0 })
        break
      }
      case 'task': {
        const title = need(s.title, 'task title')
        const home = await taskHomeOf(userId).catch(() => 'google' as const)
        out.push({ app: home === 'notion' ? 'Notion' : 'Tasks', line: `task: ${short(title, 28)}${s.due ? ` · due ${dueDay(s.due, tz)}` : ''}`, plan: [{ kind: 'notion.createTask', title, ...(s.due ? { due: s.due } : {}), ...(s.assignee ? { assignee: s.assignee } : {}) }], people: [], external: !!s.assignee })
        break
      }
      case 'notion_note': {
        const pg = await findPage(userId, need(s.page, 'the Notion page'))
        const markdown = need(s.text, 'the text to add')
        const suggest = st.notionEditMode === 'suggest'
        out.push({ app: 'Notion', line: `${suggest ? 'suggest on' : 'add to'} ${short(pg.title, 26)}`, plan: [{ kind: 'notion.append', pageId: pg.id, title: pg.title, markdown, ...(suggest ? { suggest: true } : {}) }], people: [], external: false })
        break
      }
      case 'doc': {
        const title = need(s.title, 'doc title')
        out.push({ app: 'Docs', line: `new doc: ${short(title)}`, plan: [{ kind: 'docs.create', title, markdown: need(s.text, 'the doc text') }], people: [], external: false })
        docInPlan = true
        break
      }
      case 'share': {
        const fileId = need(s.file_id, 'file_id')
        if (fileId === '$new' && !docInPlan) throw new Error('"$new" needs a doc step before it')
        const name = fileId === '$new' ? 'the new doc' : (await fileMeta(userId, fileId).catch(() => null))?.name ?? 'the file'
        const to = emails(s.to, 'who to share with')
        out.push({ app: 'Drive', line: `share ${short(name, 20)} with ${to.map(first).join(', ')}`, plan: to.map((email): PlanStep => ({ kind: 'drive.grant', fileId, email, role: st.shareRole })), people: to, external: true })
        break
      }
      case 'attach': {
        const fileId = need(s.file_id, 'file_id')
        if (fileId === '$new' && !docInPlan) throw new Error('"$new" needs a doc step before it')
        const eventId = need(s.event_id, 'event_id')
        const [e] = await sql<{ title: string | null }[]>`select title from events where user_id = ${userId} and gcal_event_id = ${eventId}`
        if (!e) throw new Error('unknown event id: call calendar_events')
        const name = fileId === '$new' ? 'the new doc' : (await fileMeta(userId, fileId).catch(() => null))?.name ?? 'the file'
        out.push({ app: 'Calendar', line: `attach to ${short(e.title ?? 'the invite', 24)}`, plan: [{ kind: 'calendar.attach', eventId, fileId, title: name }], people: [], external: false })
        break
      }
      case 'sheet_row': {
        const fileId = need(s.file_id, 'file_id')
        const name = (await fileMeta(userId, fileId).catch(() => null))?.name ?? 'the sheet'
        const row = need(s.row, 'row values')
        out.push({ app: 'Sheets', line: `add row to ${short(name, 22)}: ${short(row.join(', '), 20)}`, plan: [{ kind: 'sheets.append', fileId, title: name, tab: need(s.tab, 'tab'), row }], people: [], external: false })
        break
      }
      case 'save_file': {
        // an email attachment into Drive (optionally a named folder): the contract, the signed PDF
        const id = need(s.thread_id, 'thread_id of the email with the file')
        const [t] = await sql<{ gmailThreadId: string }[]>`select gmail_thread_id from threads where user_id = ${userId} and (gmail_thread_id = ${id} or id::text = ${id}) limit 1`
        const atts = await listAttachments(userId, t?.gmailThreadId ?? id)
        const want = (s.name ?? '').toLowerCase()
        const a = want ? atts.find(x => x.name.toLowerCase().includes(want)) : atts.length === 1 ? atts[0] : undefined
        if (!a) throw new Error(atts.length ? `which file? ${atts.map(x => x.name).join(', ')}` : 'that email has no attachment')
        out.push({ app: 'Drive', line: `save ${short(a.name, 22)} to ${s.folder ? short(s.folder, 18) : 'Drive'}`, plan: [{ kind: 'drive.saveAttachment', messageId: a.messageId, attachmentId: a.attachmentId, name: a.name, mimeType: a.mimeType, ...(s.folder ? { folder: s.folder } : {}) }], people: [], external: false })
        break
      }
      case 'sheet_update': {
        // change cells in an existing row ("mark Northwind signed in the deal tracker"); read_sheet first
        const fileId = need(s.file_id, 'file_id')
        const c = await planSheetChange(userId, fileId, need(s.match, 'the text that identifies the row (match)'), need(s.values, 'column → new value'), s.tab)
        out.push({ app: 'Sheets', line: `${short(c.rowLabel, 16)}: ${short(c.cells.map(x => `${x.column} → ${x.after}`).join(', '), 30)}`, plan: [{ kind: 'sheets.update', fileId, title: c.title, cells: c.cells }], people: [], external: false, detail: `${c.title} › ${c.rowLabel}: ${c.cells.map(x => `${x.column} ${x.before || '(empty)'} → ${x.after}`).join(', ')}` })
        break
      }
      case 'notion_update': {
        // change a row in a Notion database ("move Northwind to Won")
        const c = await planRowChange(userId, need(s.database, 'the Notion database'), need(s.match, 'the row title (match)'), need(s.values, 'property → new value'))
        const shown = Object.entries(c.set).filter(([k]) => !/:is_datetime$/.test(k)).map(([k, v]) => `${k.replace(/^date:(.+):start$/, '$1')} → ${v === '__YES__' ? 'yes' : v === '__NO__' ? 'no' : v}`).join(', ')
        out.push({ app: 'Notion', line: `${short(c.rowTitle, 16)}: ${short(shown, 30)}`, plan: [{ kind: 'notion.updateRow', pageUrl: c.pageUrl, database: c.database, rowTitle: c.rowTitle, set: c.set, before: c.before }], people: [], external: false })
        break
      }
      case 'follow_up': {
        if (!mailInPlan) throw new Error('a follow-up needs an email or reply step before it (or use follow_up on a sent thread)')
        const [who] = emails(s.to, 'who to follow up with')
        const days = Math.max(1, Math.min(14, Math.round(s.after_days ?? st.followUpDays)))
        out.push({ app: 'Wikshi', line: `then: nudge ${first(who!)} if no answer in ${days}d`, plan: [{ kind: 'followup.watch', personEmail: who!, what: need(s.text, 'what you are waiting for'), afterDays: days, threadId: '' }], people: [], external: false })
        break
      }
      case 'reminder': {
        const at = time(s.at, 'reminder time')
        if (at.getTime() < Date.now()) throw new Error('that reminder time has passed')
        out.push({ app: 'Wikshi', line: `then: remind you ${fmtSlot(at, tz)}`, plan: [{ kind: 'reminder.set', text: need(s.text, 'reminder text'), at: at.toISOString() }], people: [], external: false })
        break
      }
      default:
        throw new Error(`unknown step "${(s as { do: string }).do}"`)
    }
  }
  if (out.length < 2) throw new Error('one step: use the single-app card for it')
  return out
}
