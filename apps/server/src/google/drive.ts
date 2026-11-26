import { getSettings } from '../settings.ts'
import { google } from 'googleapis'
import { sql } from '../db.ts'
import { googleFor } from './oauth.ts'
import { rememberFiles } from '../agent/progress.ts'

// Drive: find the right file, read it, share it with the person who asked.
// The demo account is public-facing, so Wikshi only ever sees its "Wikshi"
// folder there (like the demo cast for mail); real users get their whole Drive.

export interface DriveFile { id: string; name: string; mimeType: string; modified: string; link: string }

async function scope(userId: string) {
  const [u] = await sql<{ isDemo: boolean; settings: { driveRoot?: string } }[]>`select is_demo, settings from users where id = ${userId}`
  if (!u?.isDemo) return ''
  if (!u.settings?.driveRoot) throw new Error('demo Drive folder not seeded')
  return ` and '${u.settings.driveRoot}' in parents`
}

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")

/** Full-text search over names and contents; files whose name matches come first. */
export async function searchFiles(userId: string, q: string, max = 6): Promise<DriveFile[]> {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  const words = q.toLowerCase().split(/\s+/).filter(w => w.length > 2).slice(0, 5)
  const text = words.length ? ` and (${words.map(w => `fullText contains '${esc(w)}' or name contains '${esc(w)}'`).join(' or ')})` : ''
  const res = await drive.files.list({
    q: `trashed = false and mimeType != 'application/vnd.google-apps.folder'${text}${await scope(userId)}`,
    pageSize: 25, orderBy: 'modifiedTime desc',
    fields: 'files(id,name,mimeType,modifiedTime,webViewLink)',
  })
  const files = (res.data.files ?? []).map(f => ({ id: f.id!, name: f.name ?? '', mimeType: f.mimeType ?? '', modified: f.modifiedTime ?? '', link: f.webViewLink ?? '' }))
  rememberFiles(files)
  const nameHits = (f: DriveFile) => words.filter(w => f.name.toLowerCase().includes(w)).length
  return files.map((f, i) => ({ f, score: nameHits(f) * 100 - i })).sort((a, b) => b.score - a.score).slice(0, max).map(x => x.f)
}

/** Plain text of a Google Doc/Slides/Sheet (or a text file), trimmed. */
export async function fileText(userId: string, fileId: string, max = 6000) {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  await assertInScope(userId, fileId)
  const meta = await drive.files.get({ fileId, fields: 'mimeType,name' })
  const mt = meta.data.mimeType ?? ''
  let text = ''
  if (mt.startsWith('application/vnd.google-apps.')) {
    const as = mt.endsWith('spreadsheet') ? 'text/csv' : 'text/plain'
    text = String((await drive.files.export({ fileId, mimeType: as }, { responseType: 'text' })).data)
  } else if (mt.startsWith('text/')) {
    text = String((await drive.files.get({ fileId, alt: 'media' }, { responseType: 'text' })).data)
  } else return `${meta.data.name} (${mt}): no text preview`
  if (mt.endsWith('.document') || mt.endsWith('.presentation')) await snapshotFile(userId, fileId, text).catch(() => {})
  return text.replace(/\n{3,}/g, '\n\n').slice(0, max)
}

/** Keeps the text of a Doc or deck as read now, so "what changed" can compare against it later. */
export async function snapshotFile(userId: string, fileId: string, text: string) {
  const body = text.slice(0, 20000)
  const [last] = await sql<{ text: string }[]>`select text from file_snapshots where user_id = ${userId} and file_id = ${fileId} order by taken_at desc limit 1`
  if (last?.text === body) return
  await sql`insert into file_snapshots (user_id, file_id, text) values (${userId}, ${fileId}, ${body})`
  await sql`delete from file_snapshots where user_id = ${userId} and (taken_at < now() - interval '30 days' or id in (
    select id from file_snapshots where user_id = ${userId} and file_id = ${fileId} order by taken_at desc offset 5))`
}

/** The text of a file as Wikshi last read it at or before a time (or the oldest copy it has). */
export async function snapshotBefore(userId: string, fileId: string, at: Date) {
  const [s] = await sql<{ text: string; takenAt: Date }[]>`
    select text, taken_at from file_snapshots where user_id = ${userId} and file_id = ${fileId}
    order by (taken_at <= ${at}) desc, case when taken_at <= ${at} then taken_at end desc nulls last, taken_at asc limit 1`
  return s ?? null
}

async function assertInScope(userId: string, fileId: string) {
  const s = await scope(userId)
  if (!s) return
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  const f = await drive.files.get({ fileId, fields: 'parents' })
  const [u] = await sql<{ settings: { driveRoot?: string } }[]>`select settings from users where id = ${userId}`
  if (!f.data.parents?.includes(u!.settings.driveRoot!)) throw new Error('file is outside the Wikshi folder')
}

export async function fileMeta(userId: string, fileId: string): Promise<DriveFile> {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  await assertInScope(userId, fileId)
  const f = (await drive.files.get({ fileId, fields: 'id,name,mimeType,modifiedTime,webViewLink' })).data
  return { id: f.id!, name: f.name ?? '', mimeType: f.mimeType ?? '', modified: f.modifiedTime ?? '', link: f.webViewLink ?? '' }
}

/**
 * Shares a file with someone. Silent when possible (the reply already carries
 * the link); Drive insists on its own invite email for addresses without a
 * Google account, so those get one. Verified by reading the permission back.
 */
export async function grant(userId: string, fileId: string, email: string, role: 'reader' | 'commenter' | 'writer') {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  await assertInScope(userId, fileId)
  const create = (notify: boolean) => drive.permissions.create({ fileId, sendNotificationEmail: notify, requestBody: { type: 'user', role, emailAddress: email }, fields: 'id' })
  const notify = (await getSettings(userId)).shareNotify
  const p = await create(notify).catch(err => {
    if (/no Google Account/i.test(String(err?.message))) return create(true)
    throw err
  })
  const back = await drive.permissions.get({ fileId, permissionId: p.data.id!, fields: 'role,emailAddress' })
  return { permissionId: p.data.id!, verified: back.data.emailAddress?.toLowerCase() === email.toLowerCase() && back.data.role === role }
}

/** Undo a share (activity log). */
export async function revoke(userId: string, fileId: string, permissionId: string) {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  await drive.permissions.delete({ fileId, permissionId })
}

export interface OpenComment { fileId: string; fileName: string; link: string; commentId: string; author: string; content: string; quoted: string; at: string }

/**
 * Comments that want the user: unresolved, written by someone else, mentioning
 * them (by address or first name), with no reply from them since.
 */
export async function openComments(userId: string, me: { email: string; first: string }): Promise<OpenComment[]> {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  const since = new Date(Date.now() - 14 * 24 * 3600e3).toISOString()
  const files = await drive.files.list({
    q: `trashed = false and (mimeType = 'application/vnd.google-apps.document' or mimeType = 'application/vnd.google-apps.presentation' or mimeType = 'application/vnd.google-apps.spreadsheet') and modifiedTime > '${since}'${await scope(userId)}`,
    fields: 'files(id,name,webViewLink,ownedByMe)', pageSize: 20, orderBy: 'modifiedTime desc',
  })
  const out: OpenComment[] = []
  const mentions = (t: string) => t.toLowerCase().includes(me.email.toLowerCase()) || new RegExp(`\\b${me.first}\\b`, 'i').test(t)
  for (const f of files.data.files ?? []) {
    const cs = await drive.comments.list({ fileId: f.id!, includeDeleted: false, pageSize: 50,
      fields: 'comments(id,content,resolved,createdTime,author(displayName,emailAddress,me),quotedFileContent(value),replies(author(me),createdTime))' })
    for (const c of cs.data.comments ?? []) {
      // for you: it names you, or it's a question on a file you own (your deck, your doc)
      const forMe = mentions(c.content ?? '') || (f.ownedByMe === true && /\?/.test(c.content ?? ''))
      if (c.resolved || c.author?.me || !forMe) continue
      if ((c.replies ?? []).some(r => r.author?.me)) continue
      out.push({ fileId: f.id!, fileName: f.name ?? '', link: f.webViewLink ?? '', commentId: c.id!, author: c.author?.displayName ?? 'someone',
        content: (c.content ?? '').replace(/\+?\S+@\S+/g, '').trim(), quoted: c.quotedFileContent?.value ?? '', at: c.createdTime ?? '' })
    }
  }
  return out
}

/** Replies to a comment (and resolves it if asked); verified by reading the comment back. */
export async function replyComment(userId: string, fileId: string, commentId: string, text: string, resolve: boolean) {
  const drive = google.drive({ version: 'v3', auth: await googleFor(userId) })
  await assertInScope(userId, fileId)
  const r = await drive.replies.create({ fileId, commentId, fields: 'id', requestBody: { content: text, ...(resolve ? { action: 'resolve' } : {}) } })
  const c = await drive.comments.get({ fileId, commentId, fields: 'resolved,replies(id)' })
  return { replyId: r.data.id!, verified: (c.data.replies ?? []).some(x => x.id === r.data.id) && (!resolve || c.data.resolved === true) }
}
