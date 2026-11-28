import { google } from 'googleapis'
import { googleFor } from './oauth.ts'
import { sql } from '../db.ts'
import { fileMeta } from './drive.ts'
import { attachmentBytes, listAttachments } from './workspace.ts'
import { threadText } from './gmail.ts'
import type { PlanStep } from '@wikshi/shared'

// The rest of Workspace a person reaches for by voice: forward mail with its files, send a
// Drive file as a PDF, change or cancel a meeting, copy / rename / file a document, see and
// remove who can open it, and change words across a Doc. Each returns what verification needs.

export interface MailFile { name: string; mimeType: string; data: Buffer }

const EXPORT: Record<string, string> = {
  'application/vnd.google-apps.document': 'application/pdf',
  'application/vnd.google-apps.spreadsheet': 'application/pdf',
  'application/vnd.google-apps.presentation': 'application/pdf',
  'application/vnd.google-apps.drawing': 'application/pdf',
}

/** A Drive file as an email attachment: Google Docs, Sheets and Slides go as PDFs. */
export async function driveFileForMail(userId: string, fileId: string): Promise<MailFile> {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  const f = await fileMeta(userId, fileId)
  const pdf = EXPORT[f.mimeType]
  const res = pdf
    ? await drive.files.export({ fileId, mimeType: pdf }, { responseType: 'arraybuffer' })
    : await drive.files.get({ fileId, alt: 'media' }, { responseType: 'arraybuffer' })
  const data = Buffer.from(res.data as ArrayBuffer)
  if (data.length > 20e6) throw new Error(`${f.name} is too big to email (${Math.round(data.length / 1e6)} MB): share the link instead`)
  return { name: pdf && !/\.pdf$/i.test(f.name) ? `${f.name}.pdf` : f.name, mimeType: pdf ?? f.mimeType, data }
}

export async function gmailFileForMail(userId: string, a: { messageId: string; attachmentId: string; name: string; mimeType: string }): Promise<MailFile> {
  return { name: a.name, mimeType: a.mimeType, data: await attachmentBytes(userId, a) }
}

/** multipart/mixed: the text, then each file. */
export function mimeWithFiles(headers: string[], body: string, files: MailFile[]) {
  if (!files.length) return headers.join('\r\n') + '\r\n\r\n' + body
  const b = `wk_${Math.random().toString(36).slice(2)}`
  const head = headers.filter(h => !/^Content-Type:/i.test(h)).concat(`Content-Type: multipart/mixed; boundary="${b}"`)
  const name = (n: string) => n.replace(/["\r\n]/g, '')
  const parts = [
    `--${b}\r\nContent-Type: text/plain; charset="UTF-8"\r\n\r\n${body}`,
    ...files.map(f => `--${b}\r\nContent-Type: ${f.mimeType}; name="${name(f.name)}"\r\nContent-Disposition: attachment; filename="${name(f.name)}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${f.data.toString('base64').replace(/.{76}/g, '$&\r\n')}`),
    `--${b}--`,
  ]
  return head.join('\r\n') + '\r\n\r\n' + parts.join('\r\n')
}

// ---- Calendar ---------------------------------------------------------------

async function cal(userId: string) { return google.calendar({ version: 'v3', auth: await googleFor(userId) }) }

export interface EventShape { title: string; location: string; attendees: string[]; meet: string }
export async function eventShape(userId: string, eventId: string): Promise<EventShape & { organizer: boolean; status: string }> {
  const e = (await (await cal(userId)).events.get({ calendarId: 'primary', eventId })).data
  return {
    title: e.summary ?? '', location: e.location ?? '', status: e.status ?? '',
    attendees: (e.attendees ?? []).filter(a => !a.self && !a.resource).map(a => a.email!.toLowerCase()),
    meet: e.hangoutLink ?? e.conferenceData?.entryPoints?.find(p => p.entryPointType === 'video')?.uri ?? '',
    organizer: e.organizer?.self === true || e.creator?.self === true,
  }
}

/** Add or remove people, add a Meet link, rename, set the place. Everyone invited gets Google's update. */
export async function updateEvent(userId: string, eventId: string, ch: { title?: string; location?: string; add?: string[]; remove?: string[]; meet?: boolean }) {
  const c = await cal(userId)
  const e = (await c.events.get({ calendarId: 'primary', eventId })).data
  const drop = new Set((ch.remove ?? []).map(x => x.toLowerCase()))
  const have = (e.attendees ?? []).filter(a => !drop.has(a.email!.toLowerCase()))
  for (const a of ch.add ?? []) if (!have.some(h => h.email!.toLowerCase() === a.toLowerCase())) have.push({ email: a })
  const needMeet = ch.meet && !e.hangoutLink && !e.conferenceData
  await c.events.patch({
    calendarId: 'primary', eventId, sendUpdates: 'all', ...(needMeet ? { conferenceDataVersion: 1 } : {}),
    requestBody: {
      attendees: have,
      ...(ch.title ? { summary: ch.title } : {}), ...(ch.location != null ? { location: ch.location } : {}),
      ...(needMeet ? { conferenceData: { createRequest: { requestId: `wk-${Date.now()}`, conferenceSolutionKey: { type: 'hangoutsMeet' } } } } : {}),
    },
  })
}

export async function eventMatches(userId: string, eventId: string, ch: { title?: string; location?: string; add?: string[]; remove?: string[]; meet?: boolean }) {
  const s = await eventShape(userId, eventId)
  return (!ch.title || s.title === ch.title) && (ch.location == null || s.location === ch.location)
    && (ch.add ?? []).every(a => s.attendees.includes(a.toLowerCase())) && (ch.remove ?? []).every(r => !s.attendees.includes(r.toLowerCase()))
    && (!ch.meet || !!s.meet)
}

/** Cancel a meeting the user organises: everyone gets Google's cancellation, with the note. */
export async function cancelEvent(userId: string, eventId: string, note?: string) {
  const c = await cal(userId)
  if (note) await c.events.patch({ calendarId: 'primary', eventId, sendUpdates: 'none', requestBody: { description: `${note}\n\n${(await c.events.get({ calendarId: 'primary', eventId })).data.description ?? ''}`.trim() } })
  await c.events.delete({ calendarId: 'primary', eventId, sendUpdates: 'all' })
  return (await c.events.get({ calendarId: 'primary', eventId })).data.status === 'cancelled'
}

/** Undo a cancel: a cancelled event comes back when it is set to confirmed again. */
export async function restoreEvent(userId: string, eventId: string) {
  await (await cal(userId)).events.patch({ calendarId: 'primary', eventId, sendUpdates: 'all', requestBody: { status: 'confirmed' } })
}

// ---- Drive --------------------------------------------------------------------

async function drv(userId: string) { return google.drive({ version: 'v3', auth: await googleFor(userId) }) }

/** The folder with this name (the most recent one), made if there is none. */
export async function folderNamed(userId: string, name: string, create = true) {
  const d = await drv(userId)
  // the demo account only ever works inside its Wikshi folder
  const [u] = await sql<{ isDemo: boolean; settings: { driveRoot?: string } }[]>`select is_demo, settings from users where id = ${userId}`
  const root = u?.isDemo ? u.settings?.driveRoot : undefined
  const q = `mimeType = 'application/vnd.google-apps.folder' and trashed = false and name = '${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'${root ? ` and '${root}' in parents` : ''}`
  const hit = (await d.files.list({ q, pageSize: 1, orderBy: 'modifiedTime desc', fields: 'files(id)' })).data.files?.[0]?.id
  if (hit || !create) return hit ?? null
  return (await d.files.create({ requestBody: { name, mimeType: 'application/vnd.google-apps.folder', ...(root ? { parents: [root] } : {}) }, fields: 'id' })).data.id!
}

/** A copy of a file ("a new proposal from the Acme one"), in the same place unless a folder is named. */
export async function copyFile(userId: string, fileId: string, name: string, folder?: string) {
  await fileMeta(userId, fileId)
  const d = await drv(userId)
  const parent = folder ? await folderNamed(userId, folder) : null
  const r = await d.files.copy({ fileId, fields: 'id,webViewLink', requestBody: { name, ...(parent ? { parents: [parent] } : {}) } })
  return { fileId: r.data.id!, link: r.data.webViewLink ?? '' }
}

export async function placeOf(userId: string, fileId: string) {
  const f = (await (await drv(userId)).files.get({ fileId, fields: 'name,parents' })).data
  return { name: f.name ?? '', parents: f.parents ?? [] }
}

/** Rename and/or move into a folder (made if missing). Returns where it was, for undo. */
export async function moveFile(userId: string, fileId: string, ch: { name?: string; folder?: string }) {
  await fileMeta(userId, fileId)
  const d = await drv(userId)
  const before = await placeOf(userId, fileId)
  const to = ch.folder ? await folderNamed(userId, ch.folder) : null
  await d.files.update({
    fileId, requestBody: ch.name ? { name: ch.name } : {},
    ...(to && !before.parents.includes(to) ? { addParents: to, removeParents: before.parents.join(',') } : {}),
  })
  return { before, folderId: to }
}

export async function restorePlace(userId: string, fileId: string, before: { name: string; parents: string[] }) {
  const d = await drv(userId)
  const now = await placeOf(userId, fileId)
  const moved = before.parents.length && now.parents.join(',') !== before.parents.join(',')
  await d.files.update({ fileId, requestBody: { name: before.name }, ...(moved ? { addParents: before.parents.join(','), removeParents: now.parents.join(',') } : {}) })
}

export interface Access { owner: string; link: string; people: { email: string; name: string; role: string; id: string }[]; lastEditor: string; modified: string; name: string }
/** Who can open a file: its owner, each person and their role, and whether anyone with the link can. */
export async function fileAccess(userId: string, fileId: string): Promise<Access> {
  await fileMeta(userId, fileId)
  const d = await drv(userId)
  const f = (await d.files.get({ fileId, fields: 'name,modifiedTime,owners(emailAddress),lastModifyingUser(displayName,emailAddress)' })).data
  const perms = (await d.permissions.list({ fileId, fields: 'permissions(id,type,role,emailAddress,displayName,domain)' })).data.permissions ?? []
  const anyone = perms.find(p => p.type === 'anyone')
  const domain = perms.find(p => p.type === 'domain')
  return {
    name: f.name ?? '', modified: f.modifiedTime ?? '',
    owner: f.owners?.[0]?.emailAddress ?? '',
    lastEditor: f.lastModifyingUser?.displayName ?? f.lastModifyingUser?.emailAddress ?? '',
    link: anyone ? `anyone with the link can ${anyone.role === 'reader' ? 'view' : anyone.role === 'commenter' ? 'comment' : 'edit'}` : domain ? `anyone at ${domain.domain} can open it` : 'only the people listed',
    people: perms.filter(p => (p.type === 'user' || p.type === 'group') && p.role !== 'owner').map(p => ({ email: (p.emailAddress ?? '').toLowerCase(), name: p.displayName ?? '', role: p.role ?? '', id: p.id! })),
  }
}

/** Take someone's access away (or the "anyone with the link" access with who = "link"). */
export async function revokeAccess(userId: string, fileId: string, who: string) {
  const a = await fileAccess(userId, fileId)
  const d = await drv(userId)
  if (who === 'link') {
    const perms = (await d.permissions.list({ fileId, fields: 'permissions(id,type,role)' })).data.permissions ?? []
    const p = perms.find(x => x.type === 'anyone')
    if (!p) throw new Error('link sharing is already off')
    await d.permissions.delete({ fileId, permissionId: p.id! })
    return { type: 'anyone', role: p.role ?? 'reader', email: '' }
  }
  const p = a.people.find(x => x.email === who.toLowerCase())
  if (!p) throw new Error(`${who} has no access to ${a.name}`)
  await d.permissions.delete({ fileId, permissionId: p.id })
  return { type: 'user', role: p.role, email: p.email }
}

export async function hasAccess(userId: string, fileId: string, who: string) {
  const d = await drv(userId)
  const perms = (await d.permissions.list({ fileId, fields: 'permissions(type,emailAddress)' })).data.permissions ?? []
  return who === 'link' ? perms.some(p => p.type === 'anyone') : perms.some(p => p.emailAddress?.toLowerCase() === who.toLowerCase())
}

export async function regrant(userId: string, fileId: string, r: { type: string; role: string; email: string }) {
  const d = await drv(userId)
  await d.permissions.create({ fileId, sendNotificationEmail: false, requestBody: r.type === 'anyone' ? { type: 'anyone', role: r.role } : { type: 'user', role: r.role, emailAddress: r.email } })
}

// ---- Docs ----------------------------------------------------------------------

async function docText(userId: string, fileId: string) {
  const docs = google.docs({ version: 'v1', auth: await googleFor(userId) })
  const d = (await docs.documents.get({ documentId: fileId })).data
  let out = ''
  const walk = (content: unknown[] | undefined) => {
    for (const el of (content ?? []) as { paragraph?: { elements?: { textRun?: { content?: string } }[] }; table?: { tableRows?: { tableCells?: { content?: unknown[] }[] }[] } }[]) {
      for (const r of el.paragraph?.elements ?? []) out += r.textRun?.content ?? ''
      for (const row of el.table?.tableRows ?? []) for (const cell of row.tableCells ?? []) walk(cell.content)
    }
  }
  walk(d.body?.content as unknown[])
  return out
}

export async function countInDoc(userId: string, fileId: string, text: string) {
  const t = await docText(userId, fileId)
  return text ? t.split(text).length - 1 : 0
}

/** Change words everywhere in a Doc ("$40k" → "$45k"). Exact, case-sensitive. */
export async function replaceInDoc(userId: string, fileId: string, find: string, replace: string) {
  await fileMeta(userId, fileId)
  const docs = google.docs({ version: 'v1', auth: await googleFor(userId) })
  const r = await docs.documents.batchUpdate({ documentId: fileId, requestBody: { requests: [{ replaceAllText: { containsText: { text: find, matchCase: true }, replaceText: replace } }] } })
  return r.data.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0
}

/** A forward of a thread's last message, with its files (signature images left out). */
export async function buildForward(userId: string, gmailThreadId: string, o: { to: string[]; cc?: string[]; note?: string; only?: string[]; noFiles?: boolean }) {
  const text = await threadText(userId, gmailThreadId, 6000).catch(() => '')
  if (!text) throw new Error('no such thread: use search_email and pass its id')
  const last = text.split('\n\n-----\n\n').at(-1)!
  const subj = /^Subject: (.*)$/m.exec(last)?.[1] ?? ''
  const all = o.noFiles ? [] : await listAttachments(userId, gmailThreadId).catch(() => [])
  const files = (o.only?.length ? all.filter(a => o.only!.some(n => a.name.toLowerCase().includes(n.toLowerCase()))) : all)
    .filter((a, i, xs) => xs.findIndex(b => b.name === a.name) === i && !/^(image\d*\.|outlook-|logo)/i.test(a.name))
  const subject = /^(fwd?|fw):/i.test(subj) ? subj : `Fwd: ${subj}`
  const step: PlanStep = {
    kind: 'gmail.send', threadId: '', to: o.to, ...(o.cc?.length ? { cc: o.cc } : {}), subject,
    body: `${o.note ? `${o.note}\n\n` : ''}---------- Forwarded message ---------\n${last}`,
    files: files.map(f => ({ messageId: f.messageId, attachmentId: f.attachmentId, name: f.name, mimeType: f.mimeType })),
  }
  return { step, subject: subj, files: files.map(f => f.name) }
}

// ---- Slides -----------------------------------------------------------------------

/** Each slide's id and its text (shapes and tables), in order. */
export async function slidesText(userId: string, fileId: string) {
  const slides = google.slides({ version: 'v1', auth: await googleFor(userId) })
  const p = (await slides.presentations.get({ presentationId: fileId })).data
  const textOf = (els: unknown[] | undefined): string => ((els ?? []) as { shape?: { text?: { textElements?: { textRun?: { content?: string } }[] } }; table?: { tableRows?: { tableCells?: { text?: { textElements?: { textRun?: { content?: string } }[] } }[] }[] }; elementGroup?: { children?: unknown[] } }[])
    .map(e => [
      (e.shape?.text?.textElements ?? []).map(t => t.textRun?.content ?? '').join(''),
      ...(e.table?.tableRows ?? []).flatMap(r => (r.tableCells ?? []).map(c => (c.text?.textElements ?? []).map(t => t.textRun?.content ?? '').join(''))),
      textOf(e.elementGroup?.children),
    ].join('')).join('')
  return (p.slides ?? []).map((s, i) => ({ id: s.objectId!, n: i + 1, text: textOf(s.pageElements as unknown[]) }))
}

export async function countInSlides(userId: string, fileId: string, text: string, slide?: number) {
  const all = await slidesText(userId, fileId)
  return (slide ? all.filter(s => s.n === slide) : all).reduce((n, s) => n + (text ? s.text.split(text).length - 1 : 0), 0)
}

/** Change words across a deck, or on one slide ("on slide 4, 1.8M → 2.1M"). Exact, case-sensitive. */
export async function replaceInSlides(userId: string, fileId: string, find: string, replace: string, slide?: number) {
  await fileMeta(userId, fileId)
  const slides = google.slides({ version: 'v1', auth: await googleFor(userId) })
  const ids = slide ? (await slidesText(userId, fileId)).filter(s => s.n === slide).map(s => s.id) : undefined
  if (slide && !ids?.length) throw new Error(`the deck has no slide ${slide}`)
  const r = await slides.presentations.batchUpdate({ presentationId: fileId, requestBody: { requests: [{ replaceAllText: { containsText: { text: find, matchCase: true }, replaceText: replace, ...(ids ? { pageObjectIds: ids } : {}) } }] } })
  return r.data.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0
}
