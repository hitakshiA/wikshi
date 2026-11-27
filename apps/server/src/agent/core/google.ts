import { google } from 'googleapis'
import { googleFor } from '../../google/oauth.ts'
import { sql } from '../../db.ts'
import { demoCastQuery, inDemoCast } from '../../google/gmail.ts'

// The whole Google Workspace API, as two calls: read anything, write anything (writes go through the
// gate as a card). The agent learns each API from its playbook, not from one tool per action.

export const SERVICES = {
  gmail: 'v1', calendar: 'v3', drive: 'v3', docs: 'v1', sheets: 'v4', slides: 'v1', tasks: 'v1', people: 'v1',
} as const
export type Service = keyof typeof SERVICES

// a method reads when its last segment says so (freebusy.query is a POST that only reads)
const READ = /^(get|list|export|batchGet|search|searchContacts|getProfile|getBatchGet|listDirectoryPeople|searchDirectoryPeople|query)$/
export const isRead = (service: string, method: string) => {
  const last = method.split('.').at(-1) ?? ''
  if (last === 'query') return service === 'calendar' && method === 'freebusy.query'
  return READ.test(last)
}

/** The bound googleapis method for "users.threads.get" on a service. */
export async function method(userId: string, service: Service, path: string) {
  if (!(service in SERVICES)) throw new Error(`unknown service ${service}: one of ${Object.keys(SERVICES).join(', ')}`)
  const api = (google as unknown as Record<string, (o: { version: string; auth: unknown }) => unknown>)[service]!({ version: SERVICES[service], auth: await googleFor(userId) })
  let at: unknown = api
  let parent: unknown = api
  for (const seg of path.split('.')) {
    if (!/^[a-zA-Z]+$/.test(seg)) throw new Error(`bad method ${path}`)
    parent = at
    at = (at as Record<string, unknown> | undefined)?.[seg]
  }
  if (typeof at !== 'function') throw new Error(`${service}.${path} is not a method (see the playbook for the method names)`)
  return (at as (p: unknown) => Promise<{ data: unknown }>).bind(parent)
}

// ---- the demo account only ever sees the demo cast's mail and its Wikshi Drive folder ------------
async function demoOf(userId: string) {
  const [u] = await sql<{ isDemo: boolean; settings: { driveRoot?: string } }[]>`select is_demo, settings from users where id = ${userId}`
  return u?.isDemo ? { root: u.settings?.driveRoot ?? null } : null
}
export async function scopeParams(userId: string, service: Service, path: string, params: Record<string, unknown>) {
  const demo = await demoOf(userId)
  if (!demo) return params
  if (service === 'gmail' && /^users\.(threads|messages)\.list$/.test(path)) return { ...params, q: `${String(params.q ?? '')} ${demoCastQuery()}`.trim() }
  if (service === 'drive' && path === 'files.list' && demo.root) return { ...params, q: `${params.q ? `(${String(params.q)}) and ` : ''}'${demo.root}' in parents` }
  return params
}
export async function scopeResult(userId: string, service: Service, path: string, data: unknown) {
  const demo = await demoOf(userId)
  if (!demo) return data
  if (service === 'gmail' && /^users\.(threads|messages)\.get$/.test(path)) {
    const msgs = ((data as { messages?: unknown[] }).messages ?? [data]) as { payload?: { headers?: { name?: string; value?: string }[] } }[]
    const people = msgs.flatMap(m => (m.payload?.headers ?? []).filter(h => /^(from|to|cc)$/i.test(h.name ?? '')).flatMap(h => [...(h.value ?? '').matchAll(/[\w.+-]+@[\w.-]+/g)].map(x => x[0])))
    if (people.length && !people.some(inDemoCast)) throw new Error('not available on the demo account')
  }
  return data
}

// ---- shaping: what the model reads should be small and plain --------------------------------------
const NOISE = new Set(['etag', 'kind', 'selfLink', 'iconLink', 'thumbnailLink', 'hasThumbnail', 'thumbnailVersion', 'exportLinks', 'htmlLink', 'iCalUID', 'sequence', 'reminders', 'creator', 'eventType', 'historyId', 'sizeEstimate', 'internalDate', 'capabilities', 'permissionIds', 'spaces', 'linkShareMetadata', 'contentRestrictions', 'copyRequiresWriterPermission', 'writersCanShare', 'viewersCanCopyContent'])
const KEEP_HEADERS = /^(from|to|cc|bcc|subject|date|reply-to|message-id|references|in-reply-to|list-unsubscribe)$/i

function gmailText(p: { mimeType?: string; filename?: string; body?: { data?: string; attachmentId?: string; size?: number }; parts?: unknown[] } | undefined, out: { text: string[]; files: string[] }) {
  if (!p) return
  if (p.filename && p.body?.attachmentId) out.files.push(`${p.filename} (${p.mimeType}, attachmentId ${p.body.attachmentId})`)
  else if (p.mimeType === 'text/plain' && p.body?.data) out.text.push(Buffer.from(p.body.data, 'base64url').toString('utf8'))
  else if (p.mimeType === 'text/html' && p.body?.data && !out.text.length) out.text.push(Buffer.from(p.body.data, 'base64url').toString('utf8').replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s{2,}/g, ' '))
  for (const c of (p.parts ?? []) as never[]) gmailText(c, out)
}

function clean(v: unknown, depth = 0): unknown {
  if (depth > 8) return '…'
  if (Array.isArray(v)) return v.map(x => clean(x, depth + 1))
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    // a Gmail message: headers we care about, the text, and the attachments
    if (o.payload && typeof o.payload === 'object' && 'headers' in (o.payload as object)) {
      const p = o.payload as { headers?: { name?: string; value?: string }[] }
      const body = { text: [] as string[], files: [] as string[] }
      gmailText(o.payload as never, body)
      const text = body.text.join('\n').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim()
      return {
        id: o.id, threadId: o.threadId, labelIds: o.labelIds,
        headers: Object.fromEntries((p.headers ?? []).filter(h => KEEP_HEADERS.test(h.name ?? '')).map(h => [h.name, h.value])),
        text: text.length > 4000 ? text.slice(0, 4000) + ' …(cut)' : text,
        ...(body.files.length ? { attachments: body.files } : {}),
      }
    }
    const out: Record<string, unknown> = {}
    for (const [k, x] of Object.entries(o)) if (!NOISE.has(k) && x != null && x !== '') out[k] = clean(x, depth + 1)
    return out
  }
  return v
}

/** Compact JSON for the model, cut at a budget with a note on how to narrow the call. */
export function shape(data: unknown, max = 9000) {
  const s = JSON.stringify(clean(data))
  return s.length > max ? `${s.slice(0, max)}\n…(cut at ${max} chars: narrow it with fields=, maxResults/pageSize, a q filter, or a range)` : s
}
