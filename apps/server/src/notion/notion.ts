import { sql } from '../db.ts'
import { callNotion, notionToken } from './mcp.ts'

// Wikshi's Notion actions, all through Notion's hosted MCP server on the
// user's own workspace. Tasks go into the database the user picked (their real
// task list); with none picked, each task is a private page.

export const gmailUrl = (threadId: string) => `https://mail.google.com/mail/u/0/#all/${threadId}`

export interface TaskTarget { dataSourceId: string; name: string; titleProp: string; dueProp?: string; doneProp?: string; personProp?: string; doneValue?: string }

export const notionConnected = async (userId: string) => !!(await notionToken(userId))

export async function taskTarget(userId: string): Promise<TaskTarget | null> {
  const [u] = await sql<{ settings: { notionTasks?: TaskTarget } }[]>`select settings from users where id = ${userId}`
  return u?.settings?.notionTasks ?? null
}

/** Pulls the first Notion page id and URL out of a tool result. */
function firstPage(text: string) {
  const url = text.match(/https:\/\/(?:www\.)?notion\.so\/[^\s"')\]]+/)?.[0]
  const id = text.match(/"id"\s*:\s*"([0-9a-f-]{32,36})"/)?.[1] ?? url?.match(/([0-9a-f]{32})(?:\?|$)/)?.[1]
  if (!id) throw new Error(`Notion did not return a page: ${text.slice(0, 200)}`)
  return { id, url: url ?? `https://www.notion.so/${id.replace(/-/g, '')}` }
}

/** A Notion user (url) by name or email, for assigning; throws when ambiguous. */
export async function notionUser(userId: string, who: string): Promise<{ url: string; name: string }> {
  const raw = await callNotion(userId, 'notion-search', { query: who, query_type: 'user', page_size: 5 })
  const people = [...raw.matchAll(/<user id=\\?"\{\{(user:\/\/[0-9a-f-]+)\}\}\\?" name=\\?"([^"\\]*)\\?"(?: email=\\?"([^"\\]*)\\?")?/g)].map(m => ({ url: m[1]!, name: m[2]!, email: m[3] ?? '' }))
  if (!people.length) throw new Error(`no one called "${who}" in this Notion workspace`)
  const exact = people.filter(p => p.name.toLowerCase() === who.toLowerCase() || p.email.toLowerCase() === who.toLowerCase())
  if (exact.length !== 1 && people.length > 1) throw new Error(`"${who}" matches ${people.map(p => p.name).join(', ')}. Ask which.`)
  return exact[0] ?? people[0]!
}

export async function createTask(userId: string, t: { title: string; due?: string | null; person?: string; sourceUrl?: string; assignee?: string }) {
  const target = await taskTarget(userId)
  const lines = [t.person ? `With ${t.person}.` : '', t.sourceUrl ? `[Source](${t.sourceUrl})` : '', 'Added by Wikshi.'].filter(Boolean)
  const props: Record<string, unknown> = {}
  if (target) {
    props[target.titleProp] = t.title
    if (t.due && target.dueProp) { props[`date:${target.dueProp}:start`] = t.due.slice(0, 10); props[`date:${target.dueProp}:is_datetime`] = 0 }
    if (t.assignee && target.personProp) props[target.personProp] = [(await notionUser(userId, t.assignee)).url]
  } else props.title = t.title
  const out = await callNotion(userId, 'notion-create-pages', {
    ...(target ? { parent: { type: 'data_source_id', data_source_id: target.dataSourceId } } : { creation_mode: 'draft' }),
    pages: [{ properties: props, content: lines.join('\n') }],
    allow_async: false,
  })
  return firstPage(out)
}

/** Reads a task back (verify-after-execute). */
export async function taskExists(userId: string, pageId: string) {
  try { return !/<page [^>]*\bdeleted\b/.test(await callNotion(userId, 'notion-fetch', { id: pageId })) } catch { return false }
}

/** Searches the user's Notion: titles, where they live, and highlights. */
export async function searchNotion(userId: string, q: string) {
  if (!(await notionToken(userId))) return 'Notion is not connected'
  return (await callNotion(userId, 'notion-search', { query: q, page_size: 6 })).slice(0, 6000) || 'no results'
}

/** Undo a task Wikshi filed (activity log): moves the page to Notion's trash. */
export async function trashPage(userId: string, pageId: string) {
  await callNotion(userId, 'notion-delete-pages', { page_ids: [pageId], user_confirmed: true }) // the user tapped Undo on this exact task
}

/** Databases in the user's workspace that look like a task list, best first (for the "where do tasks go" picker). */
export async function findTaskLists(userId: string): Promise<TaskTarget[]> {
  const dbs = new Map<string, string>()
  for (const q of ['tasks', 'to-do', 'action items', 'todo']) {
    const text = await callNotion(userId, 'notion-search', { query: q, page_size: 10 }).catch(() => '{}')
    const res = (JSON.parse(text) as { results?: { id: string; title: string; type: string }[] }).results ?? []
    for (const r of res) if (r.type === 'database' && !dbs.has(r.id)) dbs.set(r.id, r.title)
  }
  const out: TaskTarget[] = []
  for (const id of [...dbs.keys()].slice(0, 8)) {
    const fetched = await callNotion(userId, 'notion-fetch', { id }).catch(() => '')
    out.push(...parseSchema(fetched))
  }
  // a list called "Tasks" or "To-do" beats one that only mentions them
  const score = (t: TaskTarget) => (/^(my )?(tasks|to-?dos?)$/i.test(t.name) ? 0 : 1) + (t.dueProp ? 0 : 0.5)
  return out.sort((a, b) => score(a) - score(b))
}

/** Task targets (one per data source) from a database fetch result. */
export function parseSchema(fetched: string): TaskTarget[] {
  let text = fetched
  try { text = (JSON.parse(fetched) as { text?: string }).text ?? fetched } catch { /* plain text */ }
  const out: TaskTarget[] = []
  for (const m of text.matchAll(/<data-source-state>\s*([\s\S]*?)\s*<\/data-source-state>/g)) {
    let st: { name?: string; url?: string; schema?: Record<string, { type: string; options?: { name: string }[]; groups?: Record<string, { name: string }[]> }> }
    try { st = JSON.parse(m[1]!) } catch { continue }
    const props = Object.entries(st.schema ?? {})
    const titleProp = props.find(([, v]) => v.type === 'title')?.[0]
    const ds = st.url?.replace('collection://', '')
    if (!titleProp || !ds) continue
    const dates = props.filter(([, v]) => v.type === 'date')
    const dueProp = (dates.find(([k]) => /due|deadline/i.test(k)) ?? dates[0])?.[0]
    const doneProp = props.find(([, v]) => (v.type === 'status' || v.type === 'select') && [...(v.options ?? []), ...Object.values(v.groups ?? {}).flat()].some(o => /^(done|complete|completed)$/i.test(o.name)))?.[0]
    const personProp = (props.find(([k, v]) => v.type === 'person' && /assign|owner|person|who/i.test(k)) ?? props.find(([, v]) => v.type === 'person'))?.[0]
    const doneDef = doneProp ? st.schema?.[doneProp] : undefined
    const doneValue = doneDef ? [...(doneDef.options ?? []), ...Object.values(doneDef.groups ?? {}).flat()].find(o => /^(done|complete|completed)$/i.test(o.name))?.name : undefined
    out.push({ dataSourceId: ds, name: st.name ?? 'Tasks', titleProp, ...(dueProp ? { dueProp } : {}), ...(doneProp ? { doneProp } : {}), ...(personProp ? { personProp } : {}), ...(doneValue ? { doneValue } : {}) })
  }
  return out
}

/** Where this user's tasks go: their setting, else Notion when connected, else Google Tasks. */
export async function taskHomeOf(userId: string): Promise<'notion' | 'google'> {
  const { getSettings } = await import('../settings.ts')
  const pref = (await getSettings(userId)).taskHome
  if (pref === 'google') return 'google'
  const connected = await notionConnected(userId)
  return pref === 'notion' && connected ? 'notion' : connected ? 'notion' : 'google'
}

// ---- any database row: find it, change properties (N7) -------------------------------------
export interface DataSource { id: string; name: string; props: Record<string, { type: string; options?: string[] }> }

/** All data sources (with property types) of a database fetch result. */
export function dataSourcesOf(fetched: string): DataSource[] {
  let text = fetched
  try { text = (JSON.parse(fetched) as { text?: string }).text ?? fetched } catch { /* plain text */ }
  const out: DataSource[] = []
  for (const m of text.matchAll(/<data-source-state>\s*([\s\S]*?)\s*<\/data-source-state>/g)) {
    try {
      const st = JSON.parse(m[1]!) as { name?: string; url?: string; schema?: Record<string, { type: string; options?: { name: string }[]; groups?: Record<string, { name: string }[]> }> }
      if (!st.url) continue
      // select options are a list; status options sit in groups (to_do / in_progress / complete)
      const opts = (v: { options?: { name: string }[]; groups?: Record<string, { name: string }[]> }) => v.options?.map(o => o.name) ?? (v.groups ? Object.values(v.groups).flat().map(o => o.name) : undefined)
      out.push({ id: st.url.replace('collection://', ''), name: st.name ?? 'database', props: Object.fromEntries(Object.entries(st.schema ?? {}).map(([k, v]) => [k, { type: v.type, ...(opts(v) ? { options: opts(v) } : {}) }])) })
    } catch { /* skip */ }
  }
  return out
}

/** Finds the user's database by name (best match) and returns its first data source with schema. */
export async function findDatabase(userId: string, name: string): Promise<DataSource> {
  const res = JSON.parse(await callNotion(userId, 'notion-search', { query: name, page_size: 10 })) as { results?: { id: string; title: string; type: string }[] }
  const dbs = (res.results ?? []).filter(r => r.type === 'database')
  if (!dbs.length) throw new Error(`no Notion database called "${name}"`)
  const best = dbs.find(d => d.title.toLowerCase() === name.toLowerCase()) ?? dbs[0]!
  const ds = dataSourcesOf(await callNotion(userId, 'notion-fetch', { id: best.id }))[0]
  if (!ds) throw new Error(`"${best.title}" has no readable data source (it may be a linked view)`)
  return ds
}

/** Turns "Stage: Negotiation" style values into the property formats notion-update-page expects. */
export function notionProps(ds: DataSource, changes: Record<string, string>) {
  const out: Record<string, unknown> = {}
  const names = Object.keys(ds.props)
  for (const [k0, v] of Object.entries(changes)) {
    const k = names.find(n => n.toLowerCase() === k0.toLowerCase()) ?? names.find(n => n.toLowerCase().includes(k0.toLowerCase()))
    if (!k) throw new Error(`no property "${k0}" (has: ${names.join(', ')})`)
    const p = ds.props[k]!
    if (p.type === 'date') { out[`date:${k}:start`] = v.slice(0, 10); out[`date:${k}:is_datetime`] = 0 }
    else if (p.type === 'checkbox') out[k] = /^(y|yes|true|done|checked|1)$/i.test(v) ? '__YES__' : '__NO__'
    else if (p.type === 'number') out[k] = Number(v.replace(/[^\d.-]/g, ''))
    else if ((p.type === 'select' || p.type === 'status') && p.options) {
      const opt = p.options.find(o => o.toLowerCase() === v.toLowerCase()) ?? p.options.find(o => o.toLowerCase().includes(v.toLowerCase()))
      if (!opt) throw new Error(`"${k}" can be: ${p.options.join(', ')}`)
      out[k] = opt
    } else out[k] = v
  }
  return out
}

/** Finds one row by its title and reads the current values of the properties to change. */
export async function planRowChange(userId: string, database: string, rowMatch: string, changes: Record<string, string>) {
  const ds = await findDatabase(userId, database)
  const title = Object.entries(ds.props).find(([, p]) => p.type === 'title')?.[0]
  if (!title) throw new Error('database has no title property')
  const set = notionProps(ds, changes)
  // find the row with search scoped to this database (the SQL query tool has its own small allowance)
  const rows = await rowsByTitle(userId, ds.id, title, rowMatch, Object.keys(set))
  if (!rows.length) throw new Error(`no row like "${rowMatch}" in ${ds.name}`)
  const exact = rows.filter(r => String(r[title]).toLowerCase() === rowMatch.toLowerCase())
  const pick = exact.length === 1 ? exact : rows
  if (pick.length > 1) throw new Error(`"${rowMatch}" matches ${pick.length} rows in ${ds.name}: ${pick.slice(0, 4).map(r => r[title]).join('; ')}. Ask which.`)
  const row = pick[0]!
  const before: Record<string, unknown> = {}
  for (const k of Object.keys(set)) before[k] = row[k] ?? null
  return { database: ds.name, rowTitle: String(row[title]), pageUrl: String(row.url), set, before }
}

async function rowsByTitle(userId: string, dsId: string, title: string, match: string, keys: string[]): Promise<Record<string, unknown>[]> {
  const found = JSON.parse(await callNotion(userId, 'notion-search', { query: match, data_source_url: `collection://${dsId}`, page_size: 6 })) as { results?: { id: string; title: string; url: string; type: string }[] }
  const pages = (found.results ?? []).filter(r => r.type === 'page' && r.title.toLowerCase().includes(match.toLowerCase()))
  if (pages.length) {
    return Promise.all(pages.slice(0, 6).map(async p => ({ url: `https://app.notion.com/${p.id.replace(/-/g, '')}`, [title]: p.title, ...(await rowValues(userId, p.id, keys)) })))
  }
  // not indexed yet (search lags a minute behind new rows): the SQL query, while its allowance lasts
  const res = JSON.parse(await callNotion(userId, 'notion-query-data-sources', { data: { mode: 'sql', data_source_urls: [`collection://${dsId}`],
    query: `SELECT * FROM [collection://${dsId}] WHERE "${title.replace(/"/g, '""')}" LIKE ? LIMIT 6`, params: [`%${match}%`] } })) as { results?: Record<string, unknown>[] }
  return res.results ?? []
}

/** Reads a page's current property values (for verify and the "changed since" check). */
export async function rowValues(userId: string, pageUrl: string, keys: string[]) {
  const text = await callNotion(userId, 'notion-fetch', { id: pageUrl })
  let body = text
  try { body = (JSON.parse(text) as { text?: string }).text ?? text } catch { /* */ }
  const props = JSON.parse(body.match(/<properties>\s*([\s\S]*?)\s*<\/properties>/)?.[1] ?? '{}') as Record<string, unknown>
  return Object.fromEntries(keys.map(k => [k, props[k] ?? null]))
}
const same = (a: unknown, b: unknown) => String(a ?? '').replace(/^__YES__$/, 'true').toLowerCase() === String(b ?? '').replace(/^__YES__$/, 'true').toLowerCase()

/** Writes the properties, refusing if the row changed since the card was made. */
export async function writeRow(userId: string, pageUrl: string, set: Record<string, unknown>, expect: Record<string, unknown>) {
  const cur = await rowValues(userId, pageUrl, Object.keys(expect))
  for (const [k, v] of Object.entries(expect)) if (!/:is_datetime$/.test(k) && !same(cur[k], v) && !(cur[k] == null && v == null)) throw new Error(`the row changed since: ${k} is now "${cur[k]}"`)
  await callNotion(userId, 'notion-update-page', { page_id: pageUrl, command: 'update_properties', properties: set })
}
export async function rowIs(userId: string, pageUrl: string, set: Record<string, unknown>) {
  const cur = await rowValues(userId, pageUrl, Object.keys(set))
  return Object.entries(set).filter(([k]) => !/:is_datetime$/.test(k)).every(([k, v]) => same(cur[k], v) || (typeof v === 'number' && Number(cur[k]) === v))
}

// ---- tasks due (N2) -------------------------------------------------------------------------
export interface DueTask { title: string; due: string | null; url: string; done?: boolean }
/** Open tasks due today or overdue from the user's Notion task list. */
const dueCache = new Map<string, { at: number; tasks: DueTask[] }>()
export async function notionTasksDue(userId: string): Promise<DueTask[]> {
  // read on every briefing (every voice turn): cache it so Notion's hourly allowance lasts
  const hit = dueCache.get(userId)
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.tasks
  const tasks = await notionTasksDueFresh(userId)
  dueCache.set(userId, { at: Date.now(), tasks })
  return tasks
}
async function notionTasksDueFresh(userId: string): Promise<DueTask[]> {
  const t = await taskTarget(userId)
  if (!t?.dueProp) return []
  const due = `date:${t.dueProp}:start`
  const today = new Date().toISOString().slice(0, 10)
  const q = `SELECT url, "${t.titleProp}", "${due}"${t.doneProp ? `, "${t.doneProp}"` : ''} FROM [collection://${t.dataSourceId}] WHERE "${due}" <= ?${t.doneProp && t.doneValue ? ` AND ("${t.doneProp}" IS NULL OR "${t.doneProp}" != ?)` : ''} ORDER BY "${due}" LIMIT 15`
  const res = JSON.parse(await callNotion(userId, 'notion-query-data-sources', { data: { mode: 'sql', data_source_urls: [`collection://${t.dataSourceId}`], query: q, params: [today, ...(t.doneProp && t.doneValue ? [t.doneValue] : [])] } })) as { results?: Record<string, unknown>[] }
  return (res.results ?? []).map(r => ({ title: String(r[t.titleProp] ?? ''), due: (r[due] as string | null) ?? null, url: String(r.url) }))
}

// ---- appending to a page (N3) and meeting notes (N4) ---------------------------------------
/** Finds a page by title (or takes a URL/id). */
export async function findPage(userId: string, ref: string): Promise<{ id: string; title: string; url: string }> {
  if (/^https?:|^[0-9a-f-]{32,36}$/.test(ref)) {
    const f = JSON.parse(await callNotion(userId, 'notion-fetch', { id: ref })) as { title?: string; url?: string }
    return { id: ref, title: f.title ?? 'page', url: f.url ?? ref }
  }
  const res = JSON.parse(await callNotion(userId, 'notion-search', { query: ref, page_size: 8 })) as { results?: { id: string; title: string; url: string; type: string }[] }
  const pages = (res.results ?? []).filter(r => r.type === 'page')
  if (!pages.length) throw new Error(`no Notion page like "${ref}"`)
  const exact = pages.filter(p => p.title.toLowerCase() === ref.toLowerCase())
  const near = pages.filter(p => p.title.toLowerCase().includes(ref.toLowerCase()))
  const pick = exact.length === 1 ? exact[0] : near.length === 1 ? near[0] : undefined
  if (!pick) throw new Error(near.length > 1 ? `"${ref}" could be: ${near.slice(0, 4).map(p => p.title).join('; ')}. Ask which.` : `no Notion page called "${ref}" (Notion search can take a minute to see new pages)`)
  return pick
}
export async function appendToPage(userId: string, pageId: string, markdown: string) {
  await callNotion(userId, 'notion-update-page', { page_id: pageId, command: 'insert_content', content: markdown, position: { type: 'end' } })
}
export async function pageContains(userId: string, pageId: string, text: string) {
  const raw = await callNotion(userId, 'notion-fetch', { id: pageId })
  let f = raw
  try { f = (JSON.parse(raw) as { text?: string }).text ?? raw } catch { /* plain text */ }
  const squash = (s: string) => s.replace(/[*_#>`\-]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
  return squash(f).includes(squash(text).slice(0, 120))
}
/** Undo for appendToPage: removes exactly that text if it's still there. */
export async function removeFromPage(userId: string, pageId: string, markdown: string) {
  await callNotion(userId, 'notion-update-page', { page_id: pageId, command: 'update_content', content_updates: [{ old_str: markdown.trim(), new_str: '' }] })
}

// ---- meeting notes home (settings: which database notes go into) ------------------------------
export interface NotesTarget { dataSourceId: string; name: string; titleProp: string; dateProp?: string }
export async function notesTarget(userId: string): Promise<NotesTarget | null> {
  const [u] = await sql<{ settings: { notionNotes?: NotesTarget } }[]>`select settings from users where id = ${userId}`
  return u?.settings?.notionNotes ?? null
}
/** Databases that look like meeting notes (by name), with their title and date fields. */
export async function findNotesDatabases(userId: string): Promise<NotesTarget[]> {
  const dbs = new Map<string, string>()
  for (const q of ['meeting notes', 'meetings', 'notes']) {
    const text = await callNotion(userId, 'notion-search', { query: q, page_size: 10 }).catch(() => '{}')
    for (const r of (JSON.parse(text) as { results?: { id: string; title: string; type: string }[] }).results ?? [])
      if (r.type === 'database' && !dbs.has(r.id)) dbs.set(r.id, r.title)
  }
  const out: NotesTarget[] = []
  for (const id of [...dbs.keys()].slice(0, 8)) {
    const fetched = await callNotion(userId, 'notion-fetch', { id }).catch(() => '')
    for (const t of parseSchema(fetched)) out.push({ dataSourceId: t.dataSourceId, name: t.name, titleProp: t.titleProp, ...(t.dueProp ? { dateProp: t.dueProp } : {}) })
  }
  return out.sort((a, b) => Number(/meeting/i.test(b.name)) - Number(/meeting/i.test(a.name)))
}
/** A notes page in the chosen database, dated today. */
export async function createNotesInTarget(userId: string, t: NotesTarget, title: string, content: string, tz = 'UTC') {
  const props: Record<string, unknown> = { [t.titleProp]: title }
  if (t.dateProp) { props[`date:${t.dateProp}:start`] = new Date().toLocaleDateString('en-CA', { timeZone: tz }); props[`date:${t.dateProp}:is_datetime`] = 0 }
  const out = await callNotion(userId, 'notion-create-pages', { parent: { type: 'data_source_id', data_source_id: t.dataSourceId }, pages: [{ properties: props, content }], allow_async: false })
  return firstPage(out)
}

// ---- a new project from the user's template page -------------------------------------------------
/** Pages the user keeps as templates ("Project template", "Client kickoff template"). */
export async function findTemplatePages(userId: string, hint?: string) {
  const seen = new Map<string, { id: string; title: string; url: string }>()
  for (const q of [hint ? `${hint} template` : '', 'template'].filter(Boolean)) {
    const res = JSON.parse(await callNotion(userId, 'notion-search', { query: q, page_size: 10 }).catch(() => '{}')) as { results?: { id: string; title: string; url: string; type: string }[] }
    for (const r of res.results ?? []) if (r.type === 'page' && /template/i.test(r.title) && !seen.has(r.id)) seen.set(r.id, r)
  }
  // "Project template (1)" is a stray copy of "Project template": keep the original
  const all = [...seen.values()].filter(p => !(/\(\d+\)\s*$/.test(p.title) && seen.size > 1 && [...seen.values()].some(o => o.title === p.title.replace(/\s*\(\d+\)\s*$/, ''))))
  const words = (hint ?? '').toLowerCase().split(/\s+/).filter(w => w.length > 2)
  const score = (t: string) => words.filter(w => t.toLowerCase().includes(w)).length - (/\(\d+\)\s*$/.test(t) ? 1 : 0)
  return all.sort((a, b) => score(b.title) - score(a.title))
}
const textOf = (raw: string) => { try { return (JSON.parse(raw) as { text?: string }).text ?? raw } catch { return raw } }
/** Duplicates the template page, waits for the copy, and gives it its own title. */
export async function pageFromTemplate(userId: string, templateId: string, title: string) {
  const out = await callNotion(userId, 'notion-duplicate-page', { page_id: templateId })
  // duplicate answers { page_id, page_url }
  let page: { id: string; url: string }
  try { const j = JSON.parse(out) as { page_id?: string; page_url?: string }; page = j.page_id ? { id: j.page_id, url: j.page_url ?? '' } : firstPage(out) } catch { page = firstPage(out) }
  // the copy fills in asynchronously: wait until it can be fetched, then rename it
  for (let i = 0; i < 12; i++) {
    const ok = await callNotion(userId, 'notion-fetch', { id: page.id }).then(() => true).catch(() => false)
    if (ok) break
    await new Promise(r => setTimeout(r, 1500))
  }
  await callNotion(userId, 'notion-update-page', { page_id: page.id, command: 'update_properties', properties: { title } })
  return page
}
export async function pageTitled(userId: string, pageId: string, title: string) {
  const t = textOf(await callNotion(userId, 'notion-fetch', { id: pageId }).catch(() => ''))
  return t.includes(JSON.stringify(title).slice(1, -1)) && !/<page[^>]*\bdeleted\b/.test(t)
}

// ---- files on pages ------------------------------------------------------------------------------
/** Uploads bytes to Notion and places the file at the end of the page. */
export async function attachFileToPage(userId: string, pageId: string, bytes: Buffer, name: string, mimeType: string) {
  const up = JSON.parse(await callNotion(userId, 'notion-create-file-upload', { filename: name })) as { upload_url: string; upload_headers: Record<string, string>; upload_form_field?: string }
  const fd = new FormData()
  fd.append(up.upload_form_field ?? 'file', new Blob([new Uint8Array(bytes)], { type: mimeType }), name)
  const r = await fetch(up.upload_url, { method: 'POST', headers: up.upload_headers, body: fd })
  if (!r.ok) throw new Error(`Notion upload failed (${r.status})`)
  const j = (await r.json()) as { suggested_markdown?: string; markdown_source?: string }
  const md = j.suggested_markdown ?? `<file source="${j.markdown_source}" />`
  await appendToPage(userId, pageId, md)
  return { placed: md }
}
/** The file block for `name` on the page, as fetch shows it (the name rides in the source URL, encoded). */
async function fileTag(userId: string, pageId: string, name: string) {
  const t = textOf(await callNotion(userId, 'notion-fetch', { id: pageId }))
  // Notion tidies stored names ("Booking Voucher.pdf" → "Booking_Voucher.pdf"): compare letters and digits only
  const norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  const want = norm(name)
  const nameOf = (tag: string) => { const m = tag.match(/[?&](?:amp;)?name=([^&"]+)/); try { return m ? decodeURIComponent(m[1]!.replace(/\+/g, ' ')).toLowerCase() : '' } catch { return m?.[1]?.toLowerCase() ?? '' } }
  return t.match(/<(?:pdf|file|image|video|audio)\s+source="[^"]*"\s*\/>/g)?.find(tag => norm(nameOf(tag)) === want) ?? null
}
export async function pageHasFile(userId: string, pageId: string, name: string) {
  // Notion turns the upload into a file block a moment after it's placed
  for (let i = 0; i < 4; i++) {
    if (await fileTag(userId, pageId, name)) return true
    await new Promise(r => setTimeout(r, 1500))
  }
  return false
}
export async function removeFileFromPage(userId: string, pageId: string, name: string) {
  const tag = await fileTag(userId, pageId, name)
  if (!tag) throw new Error('the file is no longer on the page')
  await callNotion(userId, 'notion-update-page', { page_id: pageId, command: 'update_content', content_updates: [{ old_str: tag, new_str: '' }] })
}

/** An open task with this exact title already in the user's task list (so the same action item isn't filed twice). */
export async function existingTask(userId: string, title: string): Promise<{ id: string; url: string } | null> {
  const target = await taskTarget(userId)
  if (!target) return null
  const found = JSON.parse(await callNotion(userId, 'notion-search', { query: title, data_source_url: `collection://${target.dataSourceId}`, page_size: 6 }).catch(() => '{}')) as { results?: { id: string; title: string; url: string; type: string }[] }
  const norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const hit = (found.results ?? []).find(r => r.type === 'page' && norm(r.title) === norm(title))
  if (!hit) return null
  if (target.doneProp && (await rowIs(userId, hit.url, { [target.doneProp]: target.doneValue ?? 'Done' }).catch(() => false))) return null
  return { id: hit.id, url: hit.url }
}
