import type { PlanStep } from '@wikshi/shared'
import { method, type Service } from './google.ts'
import { callNotion } from '../../notion/mcp.ts'

// Running the agent's own API calls after the user's tap: the state just before is kept, the call
// runs, the result is read back to check it, and the inverse that undoes it is worked out from the
// method (create → delete, change → put the old values back, label → unlabel, delete → restore).

type Api = Extract<PlanStep, { kind: 'api.call' }>
type Call = { service: string; method: string; params?: Record<string, unknown>; body?: Record<string, unknown> }
type Any = Record<string, any>

const call = async (userId: string, c: Call) =>
  (await (await method(userId, c.service as Service, c.method))({ ...(c.params ?? {}), ...(c.body ? { requestBody: c.body } : {}) })).data as Any

/** The "get" for a method's resource (events.patch → events.get), with the id params only. */
function getterOf(s: Api): Call | null {
  const parts = s.method.split('.')
  const p = s.params ?? {}
  const ids = Object.fromEntries(Object.entries(p).filter(([k]) => /Id$|^id$|^userId$|^tasklist$|^task$|^resourceName$|^calendarId$|^fileId$/.test(k)))
  if (s.service === 'sheets' && /values\.(update|append)$/.test(s.method)) return { service: 'sheets', method: 'spreadsheets.values.get', params: { spreadsheetId: p.spreadsheetId, range: p.range } }
  if (s.service === 'drive' && s.method === 'permissions.delete') return { service: 'drive', method: 'permissions.get', params: { fileId: p.fileId, permissionId: p.permissionId, fields: 'id,type,role,emailAddress,domain' } }
  if (s.service === 'gmail' && /^users\.(threads|messages)\.(modify|trash)$/.test(s.method)) return { service: 'gmail', method: `users.${parts[1]}.get`, params: { userId: 'me', id: p.id, format: 'minimal' } }
  if (s.service === 'calendar' && /^events\.(patch|update|delete)$/.test(s.method)) return { service: 'calendar', method: 'events.get', params: { calendarId: p.calendarId ?? 'primary', eventId: p.eventId } }
  if (s.service === 'drive' && s.method === 'files.update') return { service: 'drive', method: 'files.get', params: { fileId: p.fileId, fields: 'id,name,parents,trashed,description,starred' } }
  if (s.service === 'tasks' && /^tasks\.(patch|update)$/.test(s.method)) return { service: 'tasks', method: 'tasks.get', params: { tasklist: p.tasklist, task: p.task } }
  if (/\.(patch|update)$/.test(s.method) && Object.keys(ids).length) return { service: s.service, method: [...parts.slice(0, -1), 'get'].join('.'), params: ids }
  return null
}

const pick = (o: Any, keys: string[]) => Object.fromEntries(keys.map(k => [k, o?.[k] ?? null]))

/** What undoes this call, given the state before it and what it returned (null: can't be undone from here). */
function inverseOf(s: Api, before: Any | null, out: Any): Call | null {
  const p = s.params ?? {}
  const b = (s.body ?? {}) as Any
  const m = s.method
  const id = out?.id
  if (s.service === 'calendar' && m === 'events.insert' && id) return { service: 'calendar', method: 'events.delete', params: { calendarId: p.calendarId ?? 'primary', eventId: id, sendUpdates: 'all' } }
  if (s.service === 'calendar' && m === 'events.delete') return { service: 'calendar', method: 'events.patch', params: { calendarId: p.calendarId ?? 'primary', eventId: p.eventId, sendUpdates: 'all' }, body: { status: 'confirmed' } }
  if (s.service === 'calendar' && /^events\.(patch|update)$/.test(m) && before) return { service: 'calendar', method: 'events.patch', params: { calendarId: p.calendarId ?? 'primary', eventId: p.eventId, sendUpdates: p.sendUpdates ?? 'all' }, body: pick(before, Object.keys(b).filter(k => k !== 'conferenceData')) }
  if (s.service === 'drive' && /^files\.(create|copy)$/.test(m) && id) return { service: 'drive', method: 'files.update', params: { fileId: id }, body: { trashed: true } }
  if (s.service === 'drive' && m === 'files.update' && before) {
    const now = (out?.parents ?? []) as string[]
    const moved = p.addParents || p.removeParents
    return { service: 'drive', method: 'files.update', params: { fileId: p.fileId, ...(moved ? { addParents: (before.parents ?? []).join(','), removeParents: now.join(',') } : {}) }, body: pick(before, Object.keys(b)) }
  }
  if (s.service === 'drive' && m === 'permissions.create' && id) return { service: 'drive', method: 'permissions.delete', params: { fileId: p.fileId, permissionId: id } }
  if (s.service === 'drive' && m === 'permissions.update' && before) return { service: 'drive', method: 'permissions.update', params: p, body: pick(before, Object.keys(b)) }
  if (s.service === 'drive' && m === 'permissions.delete' && before) return { service: 'drive', method: 'permissions.create', params: { fileId: p.fileId, sendNotificationEmail: false }, body: { type: before.type, role: before.role, ...(before.emailAddress ? { emailAddress: before.emailAddress } : {}), ...(before.domain ? { domain: before.domain } : {}) } }
  if (s.service === 'drive' && m === 'replies.create' && id) return { service: 'drive', method: 'replies.delete', params: { fileId: p.fileId, commentId: p.commentId, replyId: id } }
  if (s.service === 'drive' && m === 'comments.create' && id) return { service: 'drive', method: 'comments.delete', params: { fileId: p.fileId, commentId: id } }
  if (s.service === 'gmail' && /^users\.(threads|messages)\.modify$/.test(m)) {
    const had = new Set<string>((before?.messages?.[0]?.labelIds ?? before?.labelIds ?? []) as string[])
    const added = ((b.addLabelIds ?? []) as string[]).filter(l => !had.has(l))
    const removed = ((b.removeLabelIds ?? []) as string[]).filter(l => had.has(l))
    return { service: 'gmail', method: m, params: p, body: { addLabelIds: removed, removeLabelIds: added } }
  }
  if (s.service === 'gmail' && /^users\.(threads|messages)\.trash$/.test(m)) return { service: 'gmail', method: m.replace('trash', 'untrash'), params: p }
  if (s.service === 'gmail' && m === 'users.labels.create' && id) return { service: 'gmail', method: 'users.labels.delete', params: { userId: 'me', id } }
  if (s.service === 'tasks' && m === 'tasks.insert' && id) return { service: 'tasks', method: 'tasks.delete', params: { tasklist: p.tasklist ?? '@default', task: id } }
  if (s.service === 'tasks' && /^tasks\.(patch|update)$/.test(m) && before) return { service: 'tasks', method: 'tasks.patch', params: { tasklist: p.tasklist, task: p.task }, body: pick(before, Object.keys(b)) }
  if (s.service === 'people' && m === 'people.createContact' && out?.resourceName) return { service: 'people', method: 'people.deleteContact', params: { resourceName: out.resourceName } }
  if (s.service === 'sheets' && m === 'spreadsheets.values.update' && before) {
    const rows = (b.values ?? []) as unknown[][]
    const old = (before.values ?? []) as unknown[][]
    return { service: 'sheets', method: 'spreadsheets.values.update', params: { spreadsheetId: p.spreadsheetId, range: p.range, valueInputOption: 'USER_ENTERED' }, body: { values: rows.map((r, i) => r.map((_, j) => old[i]?.[j] ?? '')) } }
  }
  if (s.service === 'sheets' && m === 'spreadsheets.values.append' && out?.updates?.updatedRange) return { service: 'sheets', method: 'spreadsheets.values.clear', params: { spreadsheetId: p.spreadsheetId, range: out.updates.updatedRange } }
  // Docs and Slides: changes made only of "replace X with Y" are undone by replacing back
  if ((s.service === 'docs' || s.service === 'slides') && /batchUpdate$/.test(m)) {
    const reqs = (b.requests ?? []) as Any[]
    if (reqs.length && reqs.every(r => r.replaceAllText) && before?.clean) {
      return { service: s.service, method: m, params: p, body: { requests: reqs.map(r => ({ replaceAllText: { containsText: { text: r.replaceAllText.replaceText, matchCase: true }, replaceText: r.replaceAllText.containsText.text, ...(r.replaceAllText.pageObjectIds ? { pageObjectIds: r.replaceAllText.pageObjectIds } : {}) } })) } }
    }
  }
  return null
}

/** For "replace X with Y" edits: undoing is only safe when Y wasn't in the file before. */
async function replaceIsClean(userId: string, s: Api) {
  const reqs = ((s.body ?? {}) as Any).requests as Any[] | undefined
  if (!reqs?.length || !reqs.every(r => r.replaceAllText)) return false
  const id = (s.params ?? {}).documentId ?? (s.params ?? {}).presentationId
  const doc = s.service === 'docs'
    ? await call(userId, { service: 'docs', method: 'documents.get', params: { documentId: id } })
    : await call(userId, { service: 'slides', method: 'presentations.get', params: { presentationId: id } })
  const text = JSON.stringify(doc)
  return reqs.every(r => !text.includes(String(r.replaceAllText.replaceText)))
}

export async function runApiCall(userId: string, s: Api) {
  const g = getterOf(s)
  const before: Any | null = g ? await call(userId, g).catch(() => null) : null
  const clean = (s.service === 'docs' || s.service === 'slides') && /batchUpdate$/.test(s.method) ? await replaceIsClean(userId, s).catch(() => false) : false
  const params = { ...(s.params ?? {}), ...(s.body ? { requestBody: s.body } : {}), ...(s.media ? { media: s.media } : {}) }
  const out = (await (await method(userId, s.service as Service, s.method))(params)).data as Any
  const undo = inverseOf(s, clean ? { ...(before ?? {}), clean } : before, out ?? {})
  return { id: out?.id ?? out?.resourceName ?? out?.spreadsheetId ?? out?.documentId ?? null, undo, ok: true }
}

/** Read it back: a change shows in the resource; anything else counts when the API accepted it. */
export async function verifyApiCall(userId: string, s: Api, result: Any) {
  if (!result?.ok) return false
  const g = getterOf(s)
  const b = (s.body ?? {}) as Any
  if (!g || /delete|trash/.test(s.method)) return true
  const now = await call(userId, g).catch(() => null)
  if (!now) return /delete/.test(s.method)
  // cells: what was written must now be there (formulas and number formats can render differently, so values only when plain)
  if (s.service === 'sheets' && /values\.update$/.test(s.method)) {
    const want = (b.values ?? []) as unknown[][]
    const got = (now.values ?? []) as unknown[][]
    return want.every((r, i) => r.every((v, j) => typeof v !== 'string' || v.startsWith('=') || String(got[i]?.[j] ?? '') === v))
  }
  // scalar fields the call set must now read the same (ranges and options are echoed back reformatted)
  for (const [k, v] of Object.entries(b)) {
    if (/^(range|majorDimension|valueInputOption|sendUpdates)$/.test(k)) continue
    if (v === null || typeof v === 'object') continue
    if (now[k] !== undefined && String(now[k]) !== String(v)) return false
  }
  return true
}

export async function undoApiCall(userId: string, result: Any) {
  if (!result?.undo) throw new Error("this change can't be undone from here: open the file's version history")
  await call(userId, result.undo as Call)
}

export async function runNotionCall(userId: string, s: Extract<PlanStep, { kind: 'notion.call' }>) {
  const text = await callNotion(userId, s.tool, s.args)
  const id = text.match(/"id"\s*:\s*"([0-9a-f-]{32,36})"/)?.[1] ?? null
  return { ok: true, id, text: text.slice(0, 500) }
}
