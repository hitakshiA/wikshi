import { clearWaiting } from './workspace.ts'
import { google, type gmail_v1 } from 'googleapis'
import { sql } from '../db.ts'
import { googleFor } from './oauth.ts'
import { log } from '../log.ts'
import { config } from '../config.ts'

// Gmail sync: an initial window, then incremental history. We keep only
// headers, a snippet and participants; bodies are fetched on demand.

/** For the demo account, Wikshi only ever sees threads with the demo cast. */
export function demoCastQuery() {
  const cast = [`${config.PERSONA_FROM_DOMAIN}`, ...demoCastEmails()]
  return '(' + cast.flatMap(c => [`from:${c}`, `to:${c}`, `cc:${c}`]).join(' OR ') + ')'
}
export function demoCastEmails() {
  return (process.env.DEMO_CAST_EMAILS ?? 'hitakshia089@gmail.com').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
}
export function inDemoCast(addr: string) {
  const a = addr.toLowerCase()
  return a.endsWith('@' + config.PERSONA_FROM_DOMAIN) || demoCastEmails().includes(a)
}

const hdr = (m: gmail_v1.Schema$Message, name: string) =>
  m.payload?.headers?.find(h => h.name?.toLowerCase() === name.toLowerCase())?.value ?? ''

export function parseAddrs(v: string): { name: string; email: string }[] {
  return v
    .split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => {
      const m = s.match(/^(?:"?([^"<]*)"?\s*)?<([^>]+)>$/)
      return m ? { name: (m[1] ?? '').trim(), email: m[2]!.toLowerCase() } : { name: '', email: s.toLowerCase() }
    })
}

async function client(userId: string) {
  return google.gmail({ version: 'v1', auth: await googleFor(userId) })
}

async function isDemoUser(userId: string) {
  const [u] = await sql<{ isDemo: boolean }[]>`select is_demo from users where id = ${userId}`
  return !!u?.isDemo
}

/** Makes sure Wikshi has these threads (e.g. one a follow-up watches), syncing any it hasn't seen. */
export async function ensureThreads(userId: string, threadIds: string[]) {
  const have = new Set((await sql<{ gmailThreadId: string }[]>`select gmail_thread_id from threads where user_id = ${userId} and gmail_thread_id = any(${threadIds})`).map(r => r.gmailThreadId))
  const missing = threadIds.filter(id => !have.has(id))
  if (!missing.length) return
  const gmail = await client(userId), demo = await isDemoUser(userId)
  for (const id of missing) await syncThread(userId, gmail, id, demo).catch(() => null)
}

/** Upserts one thread (metadata only). Returns the stored row id, or null if filtered out. */
export async function syncThread(userId: string, gmail: gmail_v1.Gmail, threadId: string, demo: boolean) {
  const t = await gmail.users.threads.get({
    userId: 'me', id: threadId, format: 'metadata',
    metadataHeaders: ['From', 'To', 'Cc', 'Subject', 'Date', 'Message-ID'],
  })
  const msgs = t.data.messages ?? []
  const last = msgs[msgs.length - 1]
  if (!last) return null
  // trashed or spam in Gmail: Wikshi forgets it too (and its waiting card)
  if (msgs.every(m => (m.labelIds ?? []).some(l => l === 'TRASH' || l === 'SPAM'))) {
    await sql`delete from threads where user_id = ${userId} and gmail_thread_id = ${threadId}`
    await retireCardsForThread(userId, threadId)
    return null
  }
  const participants = new Set<string>()
  for (const m of msgs) for (const h of ['From', 'To', 'Cc']) for (const a of parseAddrs(hdr(m, h))) participants.add(a.email)
  if (demo && ![...participants].some(inDemoCast)) return null
  const from = parseAddrs(hdr(last, 'From'))[0]
  // someone answered a thread labelled "Waiting on": take the label off
  if (from && !(last.labelIds ?? []).includes('SENT')) void clearWaiting(userId, threadId, [...new Set(msgs.flatMap(m => m.labelIds ?? []))]).catch(() => {})
  const [row] = await sql<{ id: string }[]>`
    insert into threads (user_id, gmail_thread_id, subject, participants, last_message_id, last_from, last_from_name, last_at, snippet)
    values (${userId}, ${threadId}, ${hdr(last, 'Subject')}, ${[...participants]}, ${last.id ?? null},
            ${from?.email ?? null}, ${from?.name || null}, ${last.internalDate ? new Date(Number(last.internalDate)) : null}, ${last.snippet ?? null})
    on conflict (user_id, gmail_thread_id) do update set
      subject = excluded.subject, participants = excluded.participants,
      last_message_id = excluded.last_message_id, last_from = excluded.last_from, last_from_name = excluded.last_from_name,
      last_at = excluded.last_at, snippet = excluded.snippet,
      analyzed_at = case when threads.last_message_id is distinct from excluded.last_message_id then null else threads.analyzed_at end
    returning id`
  // remember people
  for (const m of msgs) for (const a of [...parseAddrs(hdr(m, 'From')), ...parseAddrs(hdr(m, 'To'))]) {
    if (!a.email) continue
    await sql`insert into people (user_id, email, name, last_contact_at)
      values (${userId}, ${a.email}, ${a.name || null}, ${m.internalDate ? new Date(Number(m.internalDate)) : null})
      on conflict (user_id, email) do update set
        name = coalesce(nullif(excluded.name, ''), people.name),
        last_contact_at = greatest(people.last_contact_at, excluded.last_contact_at)`
  }
  return row?.id ?? null
}

const isQuota = (err: unknown) => /quota|rate limit|429/i.test(String((err as { message?: string })?.message ?? err))

/**
 * First sync for a new user. Paced (Gmail limits units per minute per user),
 * resumable (threads already stored are skipped, so a retry continues where
 * it stopped), capped, and it waits out a quota error instead of failing.
 */
export async function initialSync(userId: string, days = 14) {
  const gmail = await client(userId)
  const demo = await isDemoUser(userId)
  const q = `newer_than:${days}d -in:chats -category:promotions -category:social` + (demo ? ' ' + demoCastQuery() : '')
  const prof = await gmail.users.getProfile({ userId: 'me' })
  const MAX = Number(process.env.FIRST_SYNC_THREADS ?? 150)
  const ids: string[] = []
  let pageToken: string | undefined
  do {
    const res = await gmail.users.threads.list({ userId: 'me', q, maxResults: 100, ...(pageToken ? { pageToken } : {}) })
    for (const t of res.data.threads ?? []) if (t.id) ids.push(t.id)
    pageToken = res.data.nextPageToken ?? undefined
  } while (pageToken && ids.length < MAX)
  const have = new Set((await sql<{ g: string }[]>`select gmail_thread_id as g from threads where user_id = ${userId}`).map(r => r.g))
  let n = 0
  for (const id of ids.slice(0, MAX)) {
    if (have.has(id)) continue
    for (let attempt = 0; ; attempt++) {
      try {
        if (await syncThread(userId, gmail, id, demo)) n++
        break
      } catch (err) {
        if (!isQuota(err) || attempt >= 3) throw err
        log.warn({ userId, attempt }, 'gmail quota hit during first sync; waiting a minute')
        await new Promise(r => setTimeout(r, 61_000))
      }
    }
    await new Promise(r => setTimeout(r, 120)) // ≈ 8 threads a second, well inside the per-user quota
  }
  await sql`insert into sync_state (user_id, source, cursor) values (${userId}, 'gmail', ${prof.data.historyId ?? null})
    on conflict (user_id, source) do update set cursor = excluded.cursor, updated_at = now()`
  // only the newest threads are worth triaging on day one; older ones stay
  // searchable and in context, without spending the new user's allowance on them
  await sql`update threads set analyzed_at = now() where user_id = ${userId} and analyzed_at is null and id not in (
    select id from threads where user_id = ${userId} order by last_at desc nulls last limit ${Number(process.env.FIRST_TRIAGE ?? 30)})`
  log.info({ userId, threads: n, demo }, 'gmail initial sync done')
  return n
}

/** Incremental sync from the stored historyId. Returns ids of changed threads. */
export async function incrementalSync(userId: string): Promise<string[]> {
  const [st] = await sql<{ cursor: string | null }[]>`select cursor from sync_state where user_id = ${userId} and source = 'gmail'`
  if (!st?.cursor) { await initialSync(userId); return [] }
  const gmail = await client(userId)
  const demo = await isDemoUser(userId)
  const changed = new Set<string>()
  let pageToken: string | undefined
  let latest = st.cursor
  try {
    do {
      const res = await gmail.users.history.list({
        userId: 'me', startHistoryId: st.cursor, historyTypes: ['messageAdded', 'labelAdded', 'labelRemoved'],
        ...(pageToken ? { pageToken } : {}),
      })
      for (const h of res.data.history ?? []) for (const m of h.messages ?? []) if (m.threadId) changed.add(m.threadId)
      if (res.data.historyId) latest = res.data.historyId
      pageToken = res.data.nextPageToken ?? undefined
    } while (pageToken)
  } catch (err: any) {
    if (err?.code === 404) { await initialSync(userId); return [] } // history too old
    throw err
  }
  const ids: string[] = []
  for (const tid of changed) {
    // a thread deleted since the change (or otherwise gone) must never stall the whole sync
    try {
      const id = await syncThread(userId, gmail, tid, demo)
      if (id) ids.push(id)
    } catch (err: any) {
      if (err?.code === 404 || /not found/i.test(String(err?.message))) {
        await sql`delete from threads where user_id = ${userId} and gmail_thread_id = ${tid}`
        await retireCardsForThread(userId, tid)
      } else log.warn({ err: String(err), tid }, 'thread sync failed; skipped this round')
    }
  }
  await sql`update sync_state set cursor = ${latest}, updated_at = now() where user_id = ${userId} and source = 'gmail'`
  return ids
}

/** Full message bodies for the agent (text/plain preferred), newest last. */
export async function threadText(userId: string, gmailThreadId: string, maxChars = 12000) {
  const gmail = await client(userId)
  const t = await gmail.users.threads.get({ userId: 'me', id: gmailThreadId, format: 'full' })
  const parts: string[] = []
  for (const m of t.data.messages ?? []) {
    const body = extractText(m.payload).replace(/\n{3,}/g, '\n\n').trim()
    parts.push(`From: ${hdr(m, 'From')}\nTo: ${hdr(m, 'To')}${hdr(m, 'Cc') ? `\nCc: ${hdr(m, 'Cc')}` : ''}\nDate: ${hdr(m, 'Date')}\nSubject: ${hdr(m, 'Subject')}\n\n${stripQuoted(body)}`)
  }
  const s = parts.join('\n\n-----\n\n')
  return s.length > maxChars ? '…' + s.slice(-maxChars) : s
}

/** The user's own recent emails to this person (newest first, quoted text removed): their real voice with them. */
export async function sentTo(userId: string, email: string, n = 3) {
  const gmail = await client(userId)
  const list = await gmail.users.messages.list({ userId: 'me', q: `in:sent to:${email}`, maxResults: n }).catch(() => null)
  const out: string[] = []
  for (const m of list?.data.messages ?? []) {
    const full = await gmail.users.messages.get({ userId: 'me', id: m.id!, format: 'full' }).catch(() => null)
    const body = stripQuoted(extractText(full?.data.payload ?? undefined)).replace(/\n{3,}/g, '\n\n').trim()
    if (body.length > 15) out.push(body.slice(0, 600))
  }
  return out
}

function extractText(p?: gmail_v1.Schema$MessagePart): string {
  if (!p) return ''
  if (p.mimeType === 'text/plain' && p.body?.data) return Buffer.from(p.body.data, 'base64url').toString('utf8')
  for (const c of p.parts ?? []) { const s = extractText(c); if (s) return s }
  if (p.mimeType === 'text/html' && p.body?.data)
    return Buffer.from(p.body.data, 'base64url').toString('utf8').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/[ \t]+/g, ' ')
  return ''
}

function stripQuoted(s: string) {
  const cut = s.search(/\n(On .{5,120} wrote:|-{2,} ?Original Message|From: .+\nSent: )/)
  return (cut > 0 ? s.slice(0, cut) : s).split('\n').filter(l => !l.startsWith('>')).join('\n').trim()
}

/** The newest email in a thread from someone else, as plain text a lens can show: no quoted history,
 *  no signature block, links shortened to ↗, blank lines collapsed. */
export async function originalText(userId: string, gmailThreadId: string, me: string) {
  const gmail = await client(userId)
  const t = await gmail.users.threads.get({ userId: 'me', id: gmailThreadId, format: 'full' })
  const msgs = t.data.messages ?? []
  const theirs = msgs.filter(m => !hdr(m, 'From').toLowerCase().includes(me.toLowerCase()))
  const m = theirs.at(-1) ?? msgs.at(-1)
  if (!m) return null
  const from = parseAddrs(hdr(m, 'From'))[0]
  const body = stripQuoted(extractText(m.payload))
    .split(/\n(?:-- ?\n|Sent from my |Get Outlook for )/)[0]!
    .replace(/https?:\/\/\S+/g, '↗').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim()
    // mail wraps at ~76 characters; on a lens a paragraph is one run of text
    .replace(/([^\n])\n(?!\n)/g, '$1 ')
  const at = Number(m.internalDate ?? Date.now())
  return { from: from?.name || from?.email || 'someone', at, subject: hdr(m, 'Subject'), text: body || '(no text in this email)', more: msgs.length - 1 }
}

/** Sends a reply in-thread and returns the sent message id. */
export async function sendReply(userId: string, opts: {
  threadId: string; to: string[]; cc?: string[]; bcc?: string[]; subject: string; body: string; inReplyTo?: string; references?: string
  files?: import('./more.ts').MailFile[]
}) {
  const gmail = await client(userId)
  // no thread: a fresh email, so no "Re:"
  const subject = !opts.threadId || /^re:/i.test(opts.subject) ? opts.subject : `Re: ${opts.subject}`
  const headers = [
    `To: ${opts.to.join(', ')}`,
    ...(opts.cc?.length ? [`Cc: ${opts.cc.join(', ')}`] : []),
    ...(opts.bcc?.length ? [`Bcc: ${opts.bcc.join(', ')}`] : []),
    `Subject: ${subject}`,
    ...(opts.inReplyTo ? [`In-Reply-To: ${opts.inReplyTo}`, `References: ${opts.references ?? opts.inReplyTo}`] : []),
    'Content-Type: text/plain; charset="UTF-8"',
    'MIME-Version: 1.0',
  ]
  const { mimeWithFiles } = await import('./more.ts')
  const raw = Buffer.from(mimeWithFiles(headers, opts.body, opts.files ?? [])).toString('base64url')
  const res = await gmail.users.messages.send({ userId: 'me', requestBody: { raw, ...(opts.threadId ? { threadId: opts.threadId } : {}) } })
  return res.data.id!
}

/** Verifies a message exists in Sent. */
export async function verifySent(userId: string, messageId: string) {
  const gmail = await client(userId)
  const m = await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'minimal' })
  return (m.data.labelIds ?? []).includes('SENT')
}

/** The thread a sent message landed in (a new email starts one). */
export async function sentThreadOf(userId: string, messageId: string) {
  const gmail = await client(userId)
  const m = await gmail.users.messages.get({ userId: 'me', id: messageId, format: 'minimal' })
  return m.data.threadId ?? ''
}

export async function lastMessageMeta(userId: string, gmailThreadId: string) {
  const gmail = await client(userId)
  const t = await gmail.users.threads.get({ userId: 'me', id: gmailThreadId, format: 'metadata', metadataHeaders: ['Message-ID', 'References', 'Subject', 'From', 'Reply-To', 'To', 'Cc'] })
  const last = t.data.messages?.[t.data.messages.length - 1]
  if (!last) return null
  return {
    messageId: hdr(last, 'Message-ID'),
    references: hdr(last, 'References'),
    subject: hdr(last, 'Subject'),
    from: parseAddrs(hdr(last, 'Reply-To') || hdr(last, 'From')),
    to: parseAddrs(hdr(last, 'To')),
    cc: parseAddrs(hdr(last, 'Cc')),
  }
}

/** Archives threads (removes them from the inbox). */
export async function archiveThreads(userId: string, threadIds: string[]) {
  const gmail = await client(userId)
  for (const id of threadIds) await gmail.users.threads.modify({ userId: 'me', id, requestBody: { removeLabelIds: ['INBOX'] } })
}
/** True when none of the threads is in the inbox any more. */
export async function verifyArchived(userId: string, threadIds: string[]) {
  const gmail = await client(userId)
  for (const id of threadIds) {
    const t = await gmail.users.threads.get({ userId: 'me', id, format: 'minimal' })
    if (t.data.messages?.some(m => m.labelIds?.includes('INBOX'))) return false
  }
  return true
}

/** A thread that no longer exists: its waiting cards go too. */
async function retireCardsForThread(userId: string, gmailThreadId: string) {
  await sql`update cards set status = 'expired' where user_id = ${userId} and dedupe_key = ${`thread:${gmailThreadId}`} and status in ('ready','shown')`
}
