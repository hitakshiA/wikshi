import { Readable } from 'node:stream'
import { google } from 'googleapis'
import { googleFor } from './oauth.ts'
import { sql } from '../db.ts'
import { log } from '../log.ts'
import { snapshotFile, snapshotBefore } from './drive.ts'

// More of Google Workspace, each piece a real job for a chief of staff:
// contacts (who is "Maya"?), Google Tasks (a task home when there's no Notion),
// Docs (agendas and recaps written as a real doc), Sheets (read a tracker),
// Meet (a link on every meeting it books), Gmail drafts (leave it in Drafts
// instead of sending), and focus time on the calendar.

// ---- People: resolve a name to an address ------------------------------------------------
const CONTACTS_WRITE = 'https://www.googleapis.com/auth/contacts'
/** Saving contacts needs the newer Contacts permission; accounts that signed in before it was added don't have it yet. */
export async function canSaveContacts(userId: string) {
  const [a] = await sql<{ scopes: string[] }[]>`select scopes from accounts where user_id = ${userId} and provider = 'google' and status = 'active' limit 1`
  return !!a?.scopes?.includes(CONTACTS_WRITE)
}
export async function saveContact(userId: string, c: { name: string; email: string; company?: string; jobTitle?: string; phone?: string }) {
  const people = google.people({ version: 'v1', auth: await googleFor(userId) })
  const [given, ...rest] = c.name.trim().split(/\s+/)
  const r = await people.people.createContact({ personFields: 'names,emailAddresses', requestBody: {
    names: [{ givenName: given, familyName: rest.join(' ') || undefined }],
    emailAddresses: [{ value: c.email }],
    ...(c.company || c.jobTitle ? { organizations: [{ name: c.company, title: c.jobTitle }] } : {}),
    ...(c.phone ? { phoneNumbers: [{ value: c.phone }] } : {}),
  } })
  return { resourceName: r.data.resourceName ?? '' }
}
export async function contactExists(userId: string, resourceName: string, email: string) {
  const people = google.people({ version: 'v1', auth: await googleFor(userId) })
  const p = await people.people.get({ resourceName, personFields: 'emailAddresses' }).catch(() => null)
  return !!p?.data.emailAddresses?.some(e => e.value?.toLowerCase() === email.toLowerCase())
}
export async function deleteContact(userId: string, resourceName: string) {
  const people = google.people({ version: 'v1', auth: await googleFor(userId) })
  await people.people.deleteContact({ resourceName })
}

export async function findContact(userId: string, q: string) {
  const people = google.people({ version: 'v1', auth: await googleFor(userId) })
  const fields = 'names,emailAddresses,organizations,phoneNumbers'
  const out = new Map<string, string>()
  const add = (p: { names?: { displayName?: string | null }[] | null; emailAddresses?: { value?: string | null }[] | null; organizations?: { name?: string | null; title?: string | null }[] | null }) => {
    for (const e of p.emailAddresses ?? []) {
      if (!e.value || out.has(e.value)) continue
      const org = p.organizations?.[0]
      out.set(e.value, `${p.names?.[0]?.displayName ?? ''} <${e.value}>${org ? ` · ${[org.title, org.name].filter(Boolean).join(', ')}` : ''}`)
    }
  }
  // the search endpoints want a warm-up request with an empty query first
  await people.people.searchContacts({ query: '', readMask: fields }).catch(() => {})
  const [a, b] = await Promise.all([
    people.people.searchContacts({ query: q, readMask: fields, pageSize: 8 }).catch(() => null),
    people.otherContacts.search({ query: q, readMask: 'names,emailAddresses', pageSize: 8 }).catch(() => null),
  ])
  for (const r of a?.data.results ?? []) if (r.person) add(r.person)
  for (const r of b?.data.results ?? []) if (r.person) add(r.person)
  // and the people Wikshi has seen in mail
  const seen = await sql<{ email: string; name: string | null }[]>`
    select email, name from people where user_id = ${userId} and (name ilike ${'%' + q + '%'} or email ilike ${'%' + q + '%'}) order by last_contact_at desc nulls last limit 5`
  for (const p of seen) if (!out.has(p.email)) out.set(p.email, `${p.name ?? ''} <${p.email}> · from your mail`)
  // never the user themself
  const [me] = await sql<{ email: string }[]>`select email from users where id = ${userId}`
  if (me) out.delete(me.email.toLowerCase()), out.delete(me.email)
  return [...out.values()].slice(0, 8)
}

// ---- Google Tasks ---------------------------------------------------------------------------
const tasksApi = async (userId: string) => google.tasks({ version: 'v1', auth: await googleFor(userId) })

export async function createGoogleTask(userId: string, t: { title: string; due?: string | null; notes?: string }) {
  const api = await tasksApi(userId)
  const res = await api.tasks.insert({ tasklist: '@default', requestBody: {
    title: t.title, ...(t.notes ? { notes: t.notes } : {}), ...(t.due ? { due: new Date(`${t.due.slice(0, 10)}T00:00:00.000Z`).toISOString() } : {}),
  } })
  return { id: res.data.id!, url: res.data.webViewLink ?? 'https://tasks.google.com' }
}
export async function googleTaskExists(userId: string, id: string) {
  const api = await tasksApi(userId)
  const r = await api.tasks.get({ tasklist: '@default', task: id }).catch(() => null)
  return !!r && !r.data.deleted
}
export async function deleteGoogleTask(userId: string, id: string) {
  await (await tasksApi(userId)).tasks.delete({ tasklist: '@default', task: id })
}
export async function listGoogleTasks(userId: string) {
  const api = await tasksApi(userId)
  const r = await api.tasks.list({ tasklist: '@default', showCompleted: false, maxResults: 30 })
  return (r.data.items ?? []).map(t => `task=${t.id} | ${t.title}${t.due ? ` | due ${t.due.slice(0, 10)}` : ''}`)
}
/** An open Google Task with this exact title, if there is one. */
export async function existingGoogleTask(userId: string, title: string) {
  const api = await tasksApi(userId)
  const r = await api.tasks.list({ tasklist: '@default', showCompleted: false, maxResults: 100 })
  const norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const t = (r.data.items ?? []).find(x => norm(x.title ?? '') === norm(title))
  return t?.id ? { id: t.id } : null
}
export async function completeGoogleTask(userId: string, id: string, done = true) {
  await (await tasksApi(userId)).tasks.patch({ tasklist: '@default', task: id, requestBody: done ? { status: 'completed' } : { status: 'needsAction', completed: null } })
}
export async function googleTaskDone(userId: string, id: string) {
  const r = await (await tasksApi(userId)).tasks.get({ tasklist: '@default', task: id }).catch(() => null)
  return r?.data.status === 'completed'
}
/** Open Google Tasks due today or earlier. */
export async function googleTasksDue(userId: string) {
  const r = await (await tasksApi(userId)).tasks.list({ tasklist: '@default', showCompleted: false, dueMax: new Date(Date.now() + 86400e3).toISOString(), maxResults: 20 })
  return (r.data.items ?? []).map(t => ({ id: t.id!, title: t.title ?? '', due: t.due?.slice(0, 10) ?? null }))
}

// ---- Docs: write a real Google Doc (Drive converts Markdown on upload) ----------------------
export async function createDoc(userId: string, d: { title: string; markdown: string; folderId?: string }) {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  const [u] = await sql<{ isDemo: boolean; settings: { driveRoot?: string } }[]>`select is_demo, settings from users where id = ${userId}`
  const parent = d.folderId ?? (u?.isDemo ? u.settings?.driveRoot : await docsFolderId(userId))
  const res = await drive.files.create({
    requestBody: { name: d.title, mimeType: 'application/vnd.google-apps.document', ...(parent ? { parents: [parent] } : {}) },
    media: { mimeType: 'text/markdown', body: Readable.from([d.markdown]) },
    fields: 'id,webViewLink',
  })
  return { id: res.data.id!, url: res.data.webViewLink ?? `https://docs.google.com/document/d/${res.data.id}` }
}
/** The Drive folder named in Settings for new docs (made if it doesn't exist yet), or undefined for My Drive. */
async function docsFolderId(userId: string) {
  const { getSettings } = await import('../settings.ts')
  const name = (await getSettings(userId)).docsFolder
  if (!name) return undefined
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  const q = `mimeType = 'application/vnd.google-apps.folder' and trashed = false and name = '${name.replace(/'/g, "\\'")}'`
  const hit = (await drive.files.list({ q, fields: 'files(id)', pageSize: 1 })).data.files?.[0]?.id
  if (hit) return hit
  return (await drive.files.create({ requestBody: { name, mimeType: 'application/vnd.google-apps.folder' }, fields: 'id' })).data.id ?? undefined
}

export async function docExists(userId: string, id: string) {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  const f = await drive.files.get({ fileId: id, fields: 'trashed' }).catch(() => null)
  return !!f && !f.data.trashed
}
export async function trashDoc(userId: string, id: string) {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  await drive.files.update({ fileId: id, requestBody: { trashed: true } })
}

// ---- Sheets: read a range (the tracker, the pipeline) --------------------------------------
export async function readSheet(userId: string, fileId: string, range?: string) {
  const sheets = google.sheets({ version: 'v4', auth: await googleFor(userId) })
  const meta = await sheets.spreadsheets.get({ spreadsheetId: fileId, fields: 'properties.title,sheets.properties.title' })
  const tabs = (meta.data.sheets ?? []).map(s => s.properties?.title ?? '')
  const r = await sheets.spreadsheets.values.get({ spreadsheetId: fileId, range: range ?? `'${tabs[0] ?? 'Sheet1'}'!A1:L60` })
  const rows = (r.data.values ?? []).map(row => row.join(' | '))
  return `${meta.data.properties?.title ?? ''} (tabs: ${tabs.join(', ')})\n${rows.join('\n')}`.slice(0, 6000)
}

// ---- Gmail drafts ---------------------------------------------------------------------------
export async function saveDraft(userId: string, d: { threadId: string; to: string[]; cc?: string[]; subject: string; body: string; inReplyTo?: string }) {
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId) })
  const subject = !d.threadId || /^re:/i.test(d.subject) ? d.subject : `Re: ${d.subject}`
  const headers = [`To: ${d.to.join(', ')}`, ...(d.cc?.length ? [`Cc: ${d.cc.join(', ')}`] : []), `Subject: ${subject}`,
    ...(d.inReplyTo ? [`In-Reply-To: ${d.inReplyTo}`, `References: ${d.inReplyTo}`] : []), 'Content-Type: text/plain; charset="UTF-8"', 'MIME-Version: 1.0']
  const raw = Buffer.from(headers.join('\r\n') + '\r\n\r\n' + d.body).toString('base64url')
  const res = await gmail.users.drafts.create({ userId: 'me', requestBody: { message: { raw, ...(d.threadId ? { threadId: d.threadId } : {}) } } })
  return { draftId: res.data.id!, messageId: res.data.message?.id ?? '' }
}
export async function draftExists(userId: string, draftId: string) {
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId) })
  return !!(await gmail.users.drafts.get({ userId: 'me', id: draftId, format: 'minimal' }).catch(() => null))
}

// ---- Calendar: focus time -------------------------------------------------------------------
export async function focusTime(userId: string, f: { start: string; end: string; title?: string }) {
  const cal = google.calendar({ version: 'v3', auth: await googleFor(userId) })
  const body = { summary: f.title ?? 'Focus time', start: { dateTime: f.start }, end: { dateTime: f.end } }
  // a real Focus Time event (declines new invites) where the account supports it; a plain busy block otherwise
  const res = await cal.events.insert({ calendarId: 'primary', requestBody: { ...body, eventType: 'focusTime', focusTimeProperties: { autoDeclineMode: 'declineOnlyNewConflictingInvitations', chatStatus: 'doNotDisturb' }, transparency: 'opaque' } })
    .catch(err => { log.info({ err: String(err) }, 'focus time type unavailable, using a busy block'); return cal.events.insert({ calendarId: 'primary', requestBody: { ...body, transparency: 'opaque' } }) })
  return { eventId: res.data.id!, verified: res.data.status !== 'cancelled' }
}

// ---- Gmail labels: trash, spam, unarchive (each reversible by swapping add/remove) ----------
export async function labelThreads(userId: string, threadIds: string[], add: string[], remove: string[]) {
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId) })
  for (const id of threadIds) await gmail.users.threads.modify({ userId: 'me', id, requestBody: { addLabelIds: add, removeLabelIds: remove } })
}
export async function verifyLabels(userId: string, threadIds: string[], add: string[], remove: string[]) {
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId) })
  for (const id of threadIds) {
    const t = await gmail.users.threads.get({ userId: 'me', id, format: 'minimal' })
    const labels = new Set((t.data.messages ?? []).flatMap(m => m.labelIds ?? []))
    if (add.some(l => !labels.has(l)) || remove.some(l => labels.has(l))) return false
  }
  return true
}

// ---- Sheets: change cells / add a row (G1) --------------------------------------------------
const colName = (i: number) => { let s = ''; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s }
const q = (tab: string) => `'${tab.replace(/'/g, "''")}'`
const norm = (s: unknown) => String(s ?? '').trim().toLowerCase()

export interface CellChange { range: string; column: string; before: string; after: string }

/** Finds the row (matching `rowMatch` in any cell) and the cells for the given column names. Throws a helpful error if ambiguous. */
export async function planSheetChange(userId: string, fileId: string, rowMatch: string, changes: Record<string, string>, tab?: string) {
  const sheets = google.sheets({ version: 'v4', auth: await googleFor(userId) })
  const meta = await sheets.spreadsheets.get({ spreadsheetId: fileId, fields: 'properties.title,sheets.properties.title' })
  const tabs = (meta.data.sheets ?? []).map(s => s.properties?.title ?? '')
  const sheetTab = tab && tabs.find(t => norm(t) === norm(tab)) || tabs[0] || 'Sheet1'
  const rows = (await sheets.spreadsheets.values.get({ spreadsheetId: fileId, range: `${q(sheetTab)}!A1:Z500` })).data.values ?? []
  const hi = rows.findIndex(r => r.filter(c => String(c).trim()).length >= 2) // header = first row with 2+ labels
  if (hi < 0) throw new Error('could not find a header row')
  const header = rows[hi]!.map(c => String(c))
  const colOf = (name: string) => {
    const n = norm(name)
    let i = header.findIndex(h => norm(h) === n)
    if (i < 0) i = header.findIndex(h => norm(h).includes(n) || n.includes(norm(h)) && norm(h).length > 2)
    if (i < 0) throw new Error(`no column "${name}" (columns: ${header.filter(Boolean).join(', ')})`)
    return i
  }
  const m = norm(rowMatch)
  const hits = rows.map((r, i) => ({ r, i })).filter(({ r, i }) => i > hi && r.some(c => norm(c) === m))
  const matches = hits.length ? hits : rows.map((r, i) => ({ r, i })).filter(({ r, i }) => i > hi && r.some(c => norm(c).includes(m)))
  if (!matches.length) throw new Error(`no row matching "${rowMatch}" in ${sheetTab}`)
  if (matches.length > 1) throw new Error(`"${rowMatch}" matches ${matches.length} rows: ${matches.slice(0, 4).map(x => x.r.slice(0, 3).join(' / ')).join('; ')}. Ask which.`)
  const { r: row, i: ri } = matches[0]!
  const cells: CellChange[] = Object.entries(changes).map(([column, after]) => {
    const ci = colOf(column)
    return { range: `${q(sheetTab)}!${colName(ci)}${ri + 1}`, column: header[ci]!, before: String(row[ci] ?? ''), after: String(after) }
  })
  return { title: meta.data.properties?.title ?? 'sheet', tab: sheetTab, rowLabel: String(row.find(c => String(c).trim()) ?? `row ${ri + 1}`), rowNumber: ri + 1, cells }
}

/** Writes the cells, refusing if any changed since the card was made. */
export async function writeSheetCells(userId: string, fileId: string, cells: CellChange[], which: 'after' | 'before' = 'after') {
  const sheets = google.sheets({ version: 'v4', auth: await googleFor(userId) })
  const now = await sheets.spreadsheets.values.batchGet({ spreadsheetId: fileId, ranges: cells.map(c => c.range) })
  const expect = which === 'after' ? 'before' : 'after'
  now.data.valueRanges?.forEach((vr, i) => {
    const cur = String(vr.values?.[0]?.[0] ?? '')
    if (norm(cur) !== norm(cells[i]![expect])) throw new Error(`the sheet changed since: ${cells[i]!.column} is now "${cur}"`)
  })
  await sheets.spreadsheets.values.batchUpdate({ spreadsheetId: fileId, requestBody: { valueInputOption: 'USER_ENTERED', data: cells.map(c => ({ range: c.range, values: [[c[which]]] })) } })
}
export async function sheetCellsAre(userId: string, fileId: string, cells: CellChange[], which: 'after' | 'before' = 'after') {
  const sheets = google.sheets({ version: 'v4', auth: await googleFor(userId) })
  const now = await sheets.spreadsheets.values.batchGet({ spreadsheetId: fileId, ranges: cells.map(c => c.range) })
  const loose = (s: string) => norm(s).replace(/[,%\s]/g, '')
  return (now.data.valueRanges ?? []).every((vr, i) => loose(String(vr.values?.[0]?.[0] ?? '')) === loose(cells[i]![which]))
}

/** Adds a row by column names; returns the range written (for undo). */
export async function planSheetAppend(userId: string, fileId: string, values: Record<string, string>, tab?: string) {
  const sheets = google.sheets({ version: 'v4', auth: await googleFor(userId) })
  const meta = await sheets.spreadsheets.get({ spreadsheetId: fileId, fields: 'properties.title,sheets.properties.title' })
  const tabs = (meta.data.sheets ?? []).map(s => s.properties?.title ?? '')
  const sheetTab = tab && tabs.find(t => norm(t) === norm(tab)) || tabs[0] || 'Sheet1'
  const rows = (await sheets.spreadsheets.values.get({ spreadsheetId: fileId, range: `${q(sheetTab)}!A1:Z60` })).data.values ?? []
  const header = (rows.find(r => r.filter(c => String(c).trim()).length >= 2) ?? []).map(c => String(c))
  if (!header.length) throw new Error('could not find a header row')
  const row = header.map(() => '')
  for (const [k, v] of Object.entries(values)) {
    const i = header.findIndex(h => norm(h) === norm(k)) >= 0 ? header.findIndex(h => norm(h) === norm(k)) : header.findIndex(h => norm(h).includes(norm(k)))
    if (i < 0) throw new Error(`no column "${k}" (columns: ${header.filter(Boolean).join(', ')})`)
    row[i] = v
  }
  return { title: meta.data.properties?.title ?? 'sheet', tab: sheetTab, header, row }
}
export async function appendSheetRow(userId: string, fileId: string, tab: string, row: string[]) {
  const sheets = google.sheets({ version: 'v4', auth: await googleFor(userId) })
  const r = await sheets.spreadsheets.values.append({ spreadsheetId: fileId, range: `${q(tab)}!A1`, valueInputOption: 'USER_ENTERED', insertDataOption: 'INSERT_ROWS', requestBody: { values: [row] } })
  return r.data.updates?.updatedRange ?? ''
}
export async function rangeHas(userId: string, fileId: string, range: string, row: string[]) {
  const sheets = google.sheets({ version: 'v4', auth: await googleFor(userId) })
  const v = (await sheets.spreadsheets.values.get({ spreadsheetId: fileId, range })).data.values?.[0] ?? []
  return row.filter(Boolean).every(x => v.some(c => norm(c) === norm(x)))
}
export async function clearRange(userId: string, fileId: string, range: string) {
  const sheets = google.sheets({ version: 'v4', auth: await googleFor(userId) })
  await sheets.spreadsheets.values.clear({ spreadsheetId: fileId, range })
}

// ---- Calendar: attach a Drive file to a meeting (G4) ---------------------------------------
export async function attachToEvent(userId: string, eventId: string, fileId: string) {
  const auth = await googleFor(userId)
  const cal = google.calendar({ version: 'v3', auth })
  const drive = google.drive({ version: 'v3', auth })
  const f = (await drive.files.get({ fileId, fields: 'name,mimeType,webViewLink' })).data
  const ev = (await cal.events.get({ calendarId: 'primary', eventId })).data
  const atts = (ev.attachments ?? []).filter(a => a.fileId !== fileId)
  await cal.events.patch({ calendarId: 'primary', eventId, supportsAttachments: true, sendUpdates: 'none',
    requestBody: { attachments: [...atts, { fileUrl: f.webViewLink!, title: f.name ?? 'document', mimeType: f.mimeType ?? undefined }] } })
  return { title: f.name ?? 'document' }
}
export async function eventHasAttachment(userId: string, eventId: string, fileId: string) {
  const cal = google.calendar({ version: 'v3', auth: await googleFor(userId) })
  // Calendar can take a moment to show a just-added attachment
  for (let i = 0; i < 4; i++) {
    const ev = (await cal.events.get({ calendarId: 'primary', eventId })).data
    if ((ev.attachments ?? []).some(a => a.fileId === fileId || a.fileUrl?.includes(fileId))) return true
    await new Promise(r => setTimeout(r, 1500))
  }
  return false
}
export async function detachFromEvent(userId: string, eventId: string, fileId: string) {
  const cal = google.calendar({ version: 'v3', auth: await googleFor(userId) })
  const ev = (await cal.events.get({ calendarId: 'primary', eventId })).data
  await cal.events.patch({ calendarId: 'primary', eventId, supportsAttachments: true, sendUpdates: 'none',
    requestBody: { attachments: (ev.attachments ?? []).filter(a => a.fileId !== fileId && !a.fileUrl?.includes(fileId)) } })
}

// ---- Docs: write into an existing doc (G5) -------------------------------------------------
/** Inserts text at the end of the doc, or at the end of the section under a heading. Returns where (for undo). */
export async function appendToDoc(userId: string, fileId: string, text: string, afterHeading?: string) {
  const docs = google.docs({ version: 'v1', auth: await googleFor(userId) })
  const doc = (await docs.documents.get({ documentId: fileId })).data
  const content = doc.body?.content ?? []
  const endOfDoc = (content.at(-1)?.endIndex ?? 2) - 1
  let index = endOfDoc
  if (afterHeading) {
    const plain = (el: (typeof content)[number]) => (el.paragraph?.elements ?? []).map(e => e.textRun?.content ?? '').join('').trim().toLowerCase()
    const isHeading = (el: (typeof content)[number]) => /^HEADING_|^TITLE/.test(el.paragraph?.paragraphStyle?.namedStyleType ?? '')
    const h = content.findIndex(el => isHeading(el) && plain(el).includes(afterHeading.toLowerCase()))
    if (h < 0) throw new Error(`no heading "${afterHeading}" in the doc`)
    const next = content.findIndex((el, i) => i > h && isHeading(el))
    index = next > 0 ? (content[next]!.startIndex ?? endOfDoc) : endOfDoc
  }
  const insert = (index === endOfDoc ? '\n' : '') + text.trim() + (index === endOfDoc ? '' : '\n')
  await docs.documents.batchUpdate({ documentId: fileId, requestBody: { requests: [{ insertText: { location: { index }, text: insert } }] } })
  return { index, length: insert.length, inserted: insert, title: doc.title ?? 'doc' }
}
export async function docContains(userId: string, fileId: string, text: string) {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  const body = String((await drive.files.export({ fileId, mimeType: 'text/plain' }, { responseType: 'text' })).data)
  const squash = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()
  return squash(body).includes(squash(text).slice(0, 200))
}
/** Undo: removes exactly what was inserted, only if it is still there unchanged. */
export async function removeFromDoc(userId: string, fileId: string, index: number, inserted: string) {
  const docs = google.docs({ version: 'v1', auth: await googleFor(userId) })
  const doc = (await docs.documents.get({ documentId: fileId })).data
  let at = ''
  for (const el of doc.body?.content ?? []) for (const e of el.paragraph?.elements ?? []) {
    const s = e.startIndex ?? 0, c = e.textRun?.content ?? ''
    if (s + c.length > index && s < index + inserted.length) at += c.slice(Math.max(0, index - s), index + inserted.length - s)
  }
  if (at !== inserted) throw new Error('the doc changed around that text since: undo it in Docs')
  await docs.documents.batchUpdate({ documentId: fileId, requestBody: { requests: [{ deleteContentRange: { range: { startIndex: index, endIndex: index + inserted.length } } }] } })
}

// ---- Email attachments: list, read (Drive converts PDFs and Office files), save (G7) --------
export interface Attachment { messageId: string; attachmentId: string; name: string; mimeType: string; size: number }

export async function listAttachments(userId: string, gmailThreadId: string): Promise<Attachment[]> {
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId) })
  const t = await gmail.users.threads.get({ userId: 'me', id: gmailThreadId, format: 'full' })
  const out: Attachment[] = []
  const walk = (messageId: string, p?: { filename?: string | null; mimeType?: string | null; body?: { attachmentId?: string | null; size?: number | null } | null; parts?: unknown[] | null } | null) => {
    if (!p) return
    if (p.filename && p.body?.attachmentId) out.push({ messageId, attachmentId: p.body.attachmentId, name: p.filename, mimeType: p.mimeType ?? 'application/octet-stream', size: p.body.size ?? 0 })
    for (const c of (p.parts ?? []) as (typeof p)[]) walk(messageId, c)
  }
  for (const m of t.data.messages ?? []) walk(m.id!, m.payload as never)
  return out
}

export async function attachmentBytes(userId: string, a: Pick<Attachment, 'messageId' | 'attachmentId'>) {
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId) })
  const r = await gmail.users.messages.attachments.get({ userId: 'me', messageId: a.messageId, id: a.attachmentId })
  return Buffer.from(r.data.data ?? '', 'base64url')
}

const textCache = new Map<string, string>()
/** The text of an attachment: plain text as is; PDFs (with OCR), Word and Excel via a temporary Drive conversion. */
export async function attachmentText(userId: string, a: Attachment, max = 8000) {
  const key = `${a.messageId}:${a.name}`
  const hit = textCache.get(key)
  if (hit) return hit
  if (a.size > 15e6) return `${a.name}: too large to read (${Math.round(a.size / 1e6)} MB)`
  const bytes = await attachmentBytes(userId, a)
  let text = ''
  if (/^text\/|csv|json/.test(a.mimeType)) text = bytes.toString('utf8')
  else {
    const sheet = /spreadsheet|excel|sheet/.test(a.mimeType)
    const convertible = sheet || /pdf|word|document|presentation|powerpoint|image\//.test(a.mimeType)
    if (!convertible) return `${a.name} (${a.mimeType}): no text to read`
    const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
    const tmp = await drive.files.create({ requestBody: { name: `wikshi-read-${Date.now()}`, mimeType: sheet ? 'application/vnd.google-apps.spreadsheet' : 'application/vnd.google-apps.document' },
      media: { mimeType: a.mimeType, body: Readable.from([bytes]) }, ocrLanguage: 'en', fields: 'id' } as never) as { data: { id: string } }
    try {
      text = String((await drive.files.export({ fileId: tmp.data.id, mimeType: sheet ? 'text/csv' : 'text/plain' }, { responseType: 'text' })).data)
    } finally { await drive.files.delete({ fileId: tmp.data.id }).catch(() => {}) }
  }
  text = text.replace(/\n{3,}/g, '\n\n').slice(0, max)
  textCache.set(key, text)
  return text
}

/** Saves an attachment into Drive (a folder by name, else My Drive or the demo folder). */
export async function saveAttachment(userId: string, a: { messageId: string; attachmentId: string; name: string; mimeType: string }, folder?: string) {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  const [u] = await sql<{ isDemo: boolean; settings: { driveRoot?: string } }[]>`select is_demo, settings from users where id = ${userId}`
  let parent = u?.isDemo ? u.settings?.driveRoot : undefined
  if (!parent && folder) {
    const q = `mimeType = 'application/vnd.google-apps.folder' and trashed = false and name = '${folder.replace(/'/g, "\\'")}'`
    parent = (await drive.files.list({ q, fields: 'files(id)', pageSize: 1 })).data.files?.[0]?.id
      ?? (await drive.files.create({ requestBody: { name: folder, mimeType: 'application/vnd.google-apps.folder' }, fields: 'id' })).data.id ?? undefined
  }
  const bytes = await attachmentBytes(userId, a)
  const f = await drive.files.create({ requestBody: { name: a.name, ...(parent ? { parents: [parent] } : {}) }, media: { mimeType: a.mimeType, body: Readable.from([bytes]) }, fields: 'id,webViewLink' })
  return { fileId: f.data.id!, url: f.data.webViewLink ?? '' }
}

// ---- What changed in a Drive file since a time (G8) -----------------------------------------
export async function driveChanges(userId: string, fileId: string, since: Date) {
  const auth = await googleFor(userId)
  const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId}`
  const when = (d: Date | string) => new Intl.DateTimeFormat('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZone: u?.tz ?? 'UTC' }).format(new Date(d))
  const drive = google.drive({ version: 'v3', auth })
  const meta = (await drive.files.get({ fileId, fields: 'name,mimeType,modifiedTime,lastModifyingUser(displayName,me)' })).data
  const revs = (await drive.revisions.list({ fileId, fields: 'revisions(id,modifiedTime,lastModifyingUser(displayName,me),exportLinks)', pageSize: 200 })).data.revisions ?? []
  const after = revs.filter(r => new Date(r.modifiedTime ?? 0) > since)
  if (!after.length) return `${meta.name}: no changes since ${when(since)} (last edit ${meta.modifiedTime ? when(meta.modifiedTime) : 'unknown'})`
  const who = [...new Set(after.map(r => (r.lastModifyingUser?.me ? 'you' : r.lastModifyingUser?.displayName ?? 'someone')))].join(', ')
  let diff = ''
  // compare with the last version before the window, or (for a doc made inside it) its first version
  const base = [...revs].reverse().find(r => new Date(r.modifiedTime ?? 0) <= since) ?? (after.length > 1 ? after[0] : undefined)
  const link = (r?: { exportLinks?: Record<string, string> | null }) => r?.exportLinks?.['text/plain']
  const lines = (t: string) => t.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const diffOf = (old: string, now: string) => {
    const o = new Set(lines(old)), n = new Set(lines(now))
    const added = lines(now).filter(l => !o.has(l)).slice(0, 8), removed = lines(old).filter(l => !n.has(l)).slice(0, 5)
    return [...added.map(l => `+ ${l.slice(0, 160)}`), ...removed.map(l => `- ${l.slice(0, 160)}`)].join('\n')
  }
  const isDoc = meta.mimeType === 'application/vnd.google-apps.document'
  if (isDoc || meta.mimeType === 'application/vnd.google-apps.presentation') {
    const now = String((await drive.files.export({ fileId, mimeType: 'text/plain' }, { responseType: 'text' })).data)
    // Docs: Drive keeps the old text per revision. Slides: an old revision exports as today's text,
    // so compare with the copy Wikshi kept the last time it read the deck.
    let old = ''
    if (isDoc && link(base)) {
      const tok = (await auth.getAccessToken()).token
      old = await (await fetch(link(base)!, { headers: { Authorization: `Bearer ${tok}` } })).text()
    } else old = (await snapshotBefore(userId, fileId, since))?.text ?? ''
    if (old) diff = diffOf(old, now)
    await snapshotFile(userId, fileId, now).catch(() => {})
  }
  return `${meta.name}: ${after.length} edit${after.length === 1 ? '' : 's'} since ${when(since)} by ${who} (last ${when(after.at(-1)!.modifiedTime!)})${diff ? `\nchanged lines:\n${diff}` : ''}`
}

// ---- "Waiting on" label (G9) ---------------------------------------------------------------
const WAITING = 'Waiting on'
const labelIds = new Map<string, string>()
async function waitingLabelId(userId: string, create: boolean) {
  const hit = labelIds.get(userId)
  if (hit) return hit
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId) })
  const found = (await gmail.users.labels.list({ userId: 'me' })).data.labels?.find(l => l.name === WAITING)?.id
  const id = found ?? (create ? (await gmail.users.labels.create({ userId: 'me', requestBody: { name: WAITING, labelListVisibility: 'labelShow', messageListVisibility: 'show' } })).data.id : undefined)
  if (id) labelIds.set(userId, id)
  return id ?? null
}
/** After the user asks someone a question: label the thread until they answer (setting). */
export async function markWaiting(userId: string, threadId: string) {
  const id = await waitingLabelId(userId, true)
  if (!id) return
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId) })
  await gmail.users.threads.modify({ userId: 'me', id: threadId, requestBody: { addLabelIds: [id] } })
}
/** They answered: the thread isn't waiting any more. */
export async function clearWaiting(userId: string, threadId: string, labelsOnThread: string[]) {
  const id = labelIds.get(userId) ?? (labelsOnThread.length ? await waitingLabelId(userId, false) : null)
  if (!id || !labelsOnThread.includes(id)) return
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId) })
  await gmail.users.threads.modify({ userId: 'me', id: threadId, requestBody: { removeLabelIds: [id] } })
}
