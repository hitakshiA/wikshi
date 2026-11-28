import { google } from 'googleapis'
import { googleFor } from './oauth.ts'
import { sql } from '../db.ts'
import { log } from '../log.ts'
import type { PlanStep } from '@wikshi/shared'

// Mail on a clock (send later, snooze), one-click unsubscribe, and out of office.
// Gmail's API has no scheduled send or snooze, so Wikshi keeps both in `scheduled_mail`.

async function gm(userId: string) { return google.gmail({ version: 'v1', auth: await googleFor(userId) }) }

const labelIds = new Map<string, string>()
/** The "Snoozed" label, made the first time. */
export async function snoozeLabel(userId: string) {
  const hit = labelIds.get(userId)
  if (hit) return hit
  const g = await gm(userId)
  const all = (await g.users.labels.list({ userId: 'me' })).data.labels ?? []
  const id = all.find(l => l.name === 'Snoozed')?.id
    ?? (await g.users.labels.create({ userId: 'me', requestBody: { name: 'Snoozed', labelListVisibility: 'labelShow', messageListVisibility: 'show' } })).data.id!
  labelIds.set(userId, id)
  return id
}

export async function unsnooze(userId: string, threadIds: string[]) {
  const g = await gm(userId)
  const label = await snoozeLabel(userId)
  for (const id of threadIds) await g.users.threads.modify({ userId: 'me', id, requestBody: { addLabelIds: ['INBOX', 'UNREAD'], removeLabelIds: [label] } })
}

/** How a sender lets you leave: one-click POST, a link, or an address. */
export async function unsubscribeOptions(userId: string, threadId: string) {
  const g = await gm(userId)
  const t = await g.users.threads.get({ userId: 'me', id: threadId, format: 'metadata', metadataHeaders: ['List-Unsubscribe', 'List-Unsubscribe-Post', 'From'] })
  const m = [...(t.data.messages ?? [])].reverse().find(x => x.payload?.headers?.some(h => h.name?.toLowerCase() === 'list-unsubscribe')) ?? t.data.messages?.at(-1)
  const h = (n: string) => m?.payload?.headers?.find(x => x.name?.toLowerCase() === n.toLowerCase())?.value ?? ''
  const list = h('List-Unsubscribe')
  const urls = [...list.matchAll(/<([^>]+)>/g)].map(x => x[1]!)
  return {
    from: h('From'),
    oneClick: /One-Click/i.test(h('List-Unsubscribe-Post')) ? urls.find(u => u.startsWith('https://')) : undefined,
    mailto: urls.find(u => u.startsWith('mailto:')),
    link: urls.find(u => u.startsWith('http')),
  }
}

/** Unsubscribes the way the sender asks for, then archives the thread. A plain web link can't be done for the user. */
export async function unsubscribe(userId: string, threadId: string) {
  const o = await unsubscribeOptions(userId, threadId)
  const g = await gm(userId)
  let how = ''
  if (o.oneClick) {
    const r = await fetch(o.oneClick, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click', redirect: 'follow', signal: AbortSignal.timeout(15_000) })
    if (!r.ok) throw new Error(`the sender's unsubscribe answered ${r.status}`)
    how = 'one-click'
  } else if (o.mailto) {
    const u = new URL(o.mailto)
    const to = decodeURIComponent(u.pathname)
    const subject = u.searchParams.get('subject') ?? 'unsubscribe'
    const raw = Buffer.from([`To: ${to}`, `Subject: ${subject}`, 'Content-Type: text/plain; charset="UTF-8"', 'MIME-Version: 1.0', '', u.searchParams.get('body') ?? 'unsubscribe'].join('\r\n')).toString('base64url')
    await g.users.messages.send({ userId: 'me', requestBody: { raw } })
    how = 'email'
  } else throw new Error(o.link ? 'this sender only offers a web page to unsubscribe: open it from the email' : 'this sender gives no way to unsubscribe: screen them out instead')
  await g.users.threads.modify({ userId: 'me', id: threadId, requestBody: { removeLabelIds: ['INBOX'] } })
  return { how, verified: true }
}

// ---- Calendar --------------------------------------------------------------------

async function cal(userId: string) { return google.calendar({ version: 'v3', auth: await googleFor(userId) }) }

export async function eventStatus(userId: string, eventId: string) {
  return (await (await cal(userId)).events.get({ calendarId: 'primary', eventId })).data.status ?? ''
}

/**
 * A real Calendar "Out of office" event (Workspace): Google declines the meetings in it, with the message.
 * Personal Gmail calendars can't hold one, so there: a busy "Out of office" block, and Wikshi declines
 * each meeting in that time itself, with the same note (undo puts the old answers back).
 */
export async function outOfOffice(userId: string, s: Extract<PlanStep, { kind: 'calendar.ooo' }>) {
  const c = await cal(userId)
  const message = s.message ?? 'I’m out of office and will reply when I’m back.'
  const real = await c.events.insert({ calendarId: 'primary', requestBody: {
    summary: s.title, eventType: 'outOfOffice', transparency: 'opaque',
    start: { dateTime: s.start }, end: { dateTime: s.end },
    outOfOfficeProperties: { autoDeclineMode: s.declineExisting ? 'declineAllConflictingInvitations' : 'declineOnlyNewConflictingInvitations', declineMessage: message },
  } }).catch(err => { if (/enterprise calendar|outOfOffice/i.test(String(err?.message))) return null; throw err })
  if (real) return { eventId: real.data.id!, declined: [] }
  const block = await c.events.insert({ calendarId: 'primary', requestBody: { summary: s.title, transparency: 'opaque', start: { dateTime: s.start }, end: { dateTime: s.end }, description: message } })
  const declined: { eventId: string; prev: string }[] = []
  if (s.declineExisting) {
    const list = (await c.events.list({ calendarId: 'primary', timeMin: s.start, timeMax: s.end, singleEvents: true, maxResults: 50 })).data.items ?? []
    for (const e of list) {
      const me = e.attendees?.find(a => a.self)
      if (!me || me.organizer || e.organizer?.self || me.responseStatus === 'declined' || e.id === block.data.id) continue
      await c.events.patch({ calendarId: 'primary', eventId: e.id!, sendUpdates: 'all', requestBody: { attendees: e.attendees!.map(a => a.self ? { ...a, responseStatus: 'declined', comment: message } : a) } })
      declined.push({ eventId: e.id!, prev: me.responseStatus ?? 'needsAction' })
    }
  }
  return { eventId: block.data.id!, declined, fallback: true }
}

/** Undo: the out-of-office goes, and any meeting Wikshi declined gets its old answer back. */
export async function undoOutOfOffice(userId: string, r: { eventId: string; declined?: { eventId: string; prev: string }[] }) {
  const c = await cal(userId)
  await c.events.delete({ calendarId: 'primary', eventId: r.eventId, sendUpdates: 'none' }).catch(() => {})
  for (const d of r.declined ?? []) {
    const e = (await c.events.get({ calendarId: 'primary', eventId: d.eventId })).data
    await c.events.patch({ calendarId: 'primary', eventId: d.eventId, sendUpdates: 'all', requestBody: { attendees: (e.attendees ?? []).map(a => a.self ? { ...a, responseStatus: d.prev, comment: '' } : a) } })
  }
}

// ---- the clock -------------------------------------------------------------------

let timer: NodeJS.Timeout | null = null
export async function runDueMail() {
  const due = await sql<{ id: string; userId: string; kind: 'send' | 'unsnooze'; payload: Record<string, any> }[]>`
    update scheduled_mail set status = 'done' where id in (select id from scheduled_mail where status = 'pending' and due_at <= now() order by due_at limit 20 for update skip locked)
    returning id, user_id, kind, payload`
  for (const d of due) {
    try {
      if (d.kind === 'unsnooze') await unsnooze(d.userId, d.payload.threadIds)
      else {
        const { sendStep } = await import('../execute.ts')
        const r = await sendStep(d.userId, d.payload as never)
        await sql`update scheduled_mail set payload = payload || ${sql.json({ messageId: r.messageId } as never)} where id = ${d.id}`
      }
      await sql`insert into audit_log (user_id, actor, action, detail) values (${d.userId}, 'agent', ${d.kind === 'send' ? 'mail.sent_later' : 'mail.unsnoozed'}, ${sql.json({ id: d.id } as never)})`
    } catch (err) {
      log.warn({ err: String(err), id: d.id }, 'scheduled mail failed')
      await sql`update scheduled_mail set status = 'failed', error = ${String(err).slice(0, 300)} where id = ${d.id}`
    }
  }
}
export function startMailClock() {
  if (timer) return
  timer = setInterval(() => void runDueMail().catch(err => log.warn({ err: String(err) }, 'mail clock failed')), 20_000)
}

/** Undo: an email not sent yet is cancelled; a snoozed thread comes back now. */
export async function cancelScheduled(userId: string, id: string) {
  const [r] = await sql<{ kind: string; payload: Record<string, any> }[]>`update scheduled_mail set status = 'cancelled' where id = ${id} and user_id = ${userId} and status = 'pending' returning kind, payload`
  if (!r) {
    const [x] = await sql<{ kind: string; payload: Record<string, any> }[]>`select kind, payload from scheduled_mail where id = ${id} and user_id = ${userId}`
    if (x?.kind === 'send') throw new Error('that email has already gone out')
    if (x?.kind === 'unsnooze') return // already back in the inbox
    throw new Error('nothing to undo')
  }
  if (r.kind === 'unsnooze') await unsnooze(userId, r.payload.threadIds)
}
