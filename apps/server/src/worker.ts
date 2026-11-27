import { config } from './config.ts'
import { startReminderClock } from './agent/reminders.ts'
import { startMailClock } from './google/later.ts'
import { getSettings } from './settings.ts'
import { sql } from './db.ts'
import { initialSync, incrementalSync, ensureThreads } from './google/gmail.ts'
import { processThread } from './agent/prepare.ts'
import { runJob } from './agent/wikshi.ts'
import { endedMeetings, findNotes, packTask, jotsFor } from './agent/packs.ts'
import { playBeats } from './world/sim.ts'
import { prepareCommentCards } from './agent/comments.ts'
import { prepareNotionCommentCards } from './notion/comments.ts'
import { aiLeft } from './agent/limits.ts'
import { promisesToAct, promiseTask, markCarded, prepareFyiBundle } from './agent/promises.ts'
import { dueBriefs, briefTask, briefDoc, showDueBriefs, expireBriefs, dayBriefDue, dayTask, showDayBrief, expireDayBriefs } from './agent/briefs.ts'
import { refreshHome } from './cards.ts'
import { syncCalendar } from './google/calendar.ts'
import { prepareInviteCards, prepareConflictCards } from './agent/calendarCards.ts'
import { log } from './log.ts'
import { google } from 'googleapis'
import { googleFor } from './google/oauth.ts'

// Background loop. In production Gmail pushes via Pub/Sub; locally (and as a
// safety net) we poll history every POLL_MS. Each user is processed serially.
// with Gmail push (Pub/Sub) on, mail wakes a user at once and the poll is only a slow safety net
const POLL_MS = Number(process.env.POLL_MS ?? (config.GOOGLE_PUBSUB_TOPIC ? 120_000 : 20_000))

const pending = new Set<string>()
/** Gmail push: work on this user now (or right after the run in progress). */
export function nudgeUser(userId: string) {
  if (busy.has(userId)) { pending.add(userId); return }
  void tickUser(userId).then(() => { if (pending.delete(userId)) nudgeUser(userId) })
}

/** Keeps a Gmail watch alive per user (it lapses after 7 days; renewed daily). */
async function ensureWatch(userId: string) {
  if (!config.GOOGLE_PUBSUB_TOPIC || !(await getSettings(userId)).realtimeMail) return
  const key = `gmail-watch:${userId}`
  const [w] = await sql<{ value: { at: number } }[]>`select value from app_kv where key = ${key}`
  if (w && Date.now() - w.value.at < 20 * 3600e3) return
  try {
    const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId) })
    const r = await gmail.users.watch({ userId: 'me', requestBody: { topicName: config.GOOGLE_PUBSUB_TOPIC, labelIds: ['INBOX'], labelFilterBehavior: 'include' } })
    await sql`insert into app_kv (key, value) values (${key}, ${sql.json({ at: Date.now(), expiration: r.data.expiration } as never)})
      on conflict (key) do update set value = excluded.value, updated_at = now()`
    log.info({ userId }, 'gmail watch renewed')
  } catch (err) { log.warn({ err: String(err) }, 'gmail watch failed (polling continues)') }
}
const busy = new Set<string>()
const ticks = new Map<string, number>()

const backoff = new Map<string, number>() // user → resume time after a Google quota error
const quotaHit = (err: unknown) => /quota|rate limit|429/i.test(String((err as { message?: string })?.message ?? err))

async function tickUser(userId: string) {
  if (busy.has(userId) || (backoff.get(userId) ?? 0) > Date.now()) return
  busy.add(userId)
  try {
    await ensureWatch(userId)
    // each source on its own: a Gmail hiccup must not stop the calendar (or the rest)
    try {
      const [st] = await sql`select cursor from sync_state where user_id = ${userId} and source = 'gmail'`
      if (!st) {
        await syncTimezone(userId)
        await syncCalendar(userId).catch(err => log.warn({ err: String(err) }, 'first calendar sync failed'))
        await refreshHome(userId)
        await initialSync(userId)
      }
      else await incrementalSync(userId)
    } catch (err) {
      if (quotaHit(err)) { backoff.set(userId, Date.now() + 90_000); log.warn({ userId }, 'google quota: backing off'); return }
      log.error({ err, userId }, 'gmail sync failed')
    }
    const n = (ticks.get(userId) ?? 0) + 1
    ticks.set(userId, n)
    // past today's AI allowance: keep syncing, but no AI work until tomorrow
    const ai = (await aiLeft(userId)) > 0
    if (n % 3 === 1) {
      await syncCalendar(userId).catch(err => log.warn({ err: String(err) }, 'calendar sync failed'))
      await prepareInviteCards(userId) // no model calls
      await prepareConflictCards(userId) // no model calls
      if (ai) await followThrough(userId)
      if ((await getSettings(userId)).fyiBundle) await prepareFyiBundle(userId).catch(err => log.warn({ err: String(err) }, 'fyi bundle failed'))
      await prepareCommentCards(userId).catch(err => log.warn({ err: String(err) }, 'comment cards failed'))
      await prepareNotionCommentCards(userId).catch(err => log.warn({ err: String(err) }, 'notion comment cards failed'))
      await refreshHome(userId)
    }
    if (ai) await prepareBriefs(userId)
    if (process.env.WORLD_SIM !== 'off') await playBeats(userId).catch(err => log.warn({ err: String(err) }, 'world beat failed'))
    const pending = await sql<{ id: string; gmailThreadId: string; subject: string | null; lastFrom: string | null }[]>`
      select id, gmail_thread_id, subject, last_from from threads where user_id = ${userId} and analyzed_at is null
      order by last_at desc nulls last limit 6`
    if (pending.length && ai) {
      await handleThreads(userId, pending)
      await refreshHome(userId)
    }
  } catch (err) {
    log.error({ err, userId }, 'worker tick failed')
  } finally {
    busy.delete(userId)
  }
}

// Promises due (you owe) or overdue (they owe): the agent prepares the reply or nudge.
async function followThrough(userId: string) {
  try {
    const ps = await promisesToAct(userId)
    if (!ps.length) return
    const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId}`
    await markCarded(ps.map(p => p.id)) // first, so a failing job can't loop
    await ensureThreads(userId, ps.map(p => p.sourceRef)) // the agent works from Wikshi's copy of each thread
    await runJob(userId, promiseTask(ps, u?.tz ?? 'UTC'), 30)
  } catch (err) {
    log.error({ err, userId }, 'promise follow-through failed')
  }
}

// Before-meeting briefs: research from T-15 (the agent), take over the lens from T-11.
const briefTries = new Map<string, number>()
async function prepareBriefs(userId: string) {
  try {
    const due = (await dueBriefs(userId)).filter(m => (briefTries.get(m.gcalEventId) ?? 0) < 2)
    if (due.length) {
      const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId}`
      for (const m of due) {
        briefTries.set(m.gcalEventId, (briefTries.get(m.gcalEventId) ?? 0) + 1)
        await runJob(userId, briefTask(m, u?.tz ?? 'UTC', await briefDoc(userId, m).catch(() => '')), 20)
      }
    }
    await showDueBriefs(userId)
    await expireBriefs(userId)
    // morning brief / end-of-day wrap: made once per day per kind
    const day = await dayBriefDue(userId)
    if (day && (briefTries.get(`${day.kind}:${day.day}`) ?? 0) < 2) {
      briefTries.set(`${day.kind}:${day.day}`, (briefTries.get(`${day.kind}:${day.day}`) ?? 0) + 1)
      await runJob(userId, await dayTask(day.kind, userId, day.tz), 15)
    }
    await showDayBrief(userId)
    await expireDayBriefs(userId)
    // after-meeting packs, once the meeting's notes show up in Drive
    for (const m of (await getSettings(userId)).afterMeetingPack ? await endedMeetings(userId) : []) {
      const key = `pack:${m.gcalEventId}`
      if ((briefTries.get(key) ?? 0) >= 2) continue
      const notes = await findNotes(userId, m).catch(() => null)
      const jots = await jotsFor(userId, m.gcalEventId).catch(() => [] as string[])
      // no notes doc yet: wait for one, unless the user jotted (then wait a few minutes, then go from the jots)
      if (!notes && !(jots.length && Date.now() - m.endAt.getTime() > 4 * 60_000)) continue
      briefTries.set(key, (briefTries.get(key) ?? 0) + 1)
      await runJob(userId, packTask(m, notes, jots), 15)
    }
  } catch (err) {
    log.error({ err, userId }, 'briefs failed')
  }
}

// Threads the Wikshi agent has tried and not finished; after two tries the
// fixed pipeline (triage → card) handles them so nothing is ever stuck.
const agentTries = new Map<string, number>()
const USE_AGENT = process.env.WIKSHI_BACKGROUND !== 'pipeline'

async function handleThreads(userId: string, threads: { id: string; gmailThreadId: string; subject: string | null; lastFrom: string | null }[]) {
  const forAgent = USE_AGENT ? threads.filter(t => (agentTries.get(t.id) ?? 0) < 2) : []
  if (forAgent.length) {
    const list = forAgent.map(t => `- thread ${t.gmailThreadId}: "${t.subject ?? ''}" from ${t.lastFrom ?? '?'}`).join('\n')
    try {
      await runJob(userId, `New or updated email threads to handle (today is ${new Date().toISOString().slice(0, 10)}):\n${list}`)
    } catch (err) {
      log.error({ err, userId }, 'agent job failed')
    }
    for (const t of forAgent) agentTries.set(t.id, (agentTries.get(t.id) ?? 0) + 1)
  }
  // whatever is still unrecorded: the agent skipped it, or it's out of tries
  const left = await sql<{ id: string }[]>`select id from threads where id = any(${threads.map(t => t.id)}) and analyzed_at is null`
  for (const t of left) {
    if (USE_AGENT && (agentTries.get(t.id) ?? 0) < 2) continue // the agent gets another go next tick
    try {
      await processThread(t.id)
      agentTries.delete(t.id)
    } catch (err) {
      log.error({ err, thread: t.id }, 'process thread failed')
      await sql`update threads set analyzed_at = null where id = ${t.id}` // retry next tick
    }
  }
}

/**
 * Exactly one worker across instances (a deploy briefly runs old and new side
 * by side): whoever holds this Postgres advisory lock works, the other waits.
 */
const WORKER_LOCK = 7_349_201
let stopped = false
async function holdWorkerLock() {
  const conn = await sql.reserve()
  for (;;) {
    if (stopped) { conn.release(); return false }
    const [r] = await conn<{ ok: boolean }[]>`select pg_try_advisory_lock(${WORKER_LOCK}) as ok`
    if (r?.ok) return true // held for the life of this reserved connection
    await new Promise(res => setTimeout(res, 10_000))
  }
}

export async function startWorker() {
  process.once('SIGTERM', () => { stopped = true; log.info('worker stopping (SIGTERM)') })
  if (!(await holdWorkerLock())) return
  log.info('worker lock acquired')
  startWorkerLoop()
  startReminderClock()
  startMailClock()
}

function startWorkerLoop() {
  const run = async () => {
    if (stopped) return
    // seed-only accounts (demo-world tooling) are never synced or processed
    const users = await sql<{ userId: string }[]>`
      select distinct a.user_id from accounts a join users u on u.id = a.user_id
      where a.provider = 'google' and a.status = 'active' and coalesce((u.settings->>'seedOnly')::boolean, false) = false
        and 'https://www.googleapis.com/auth/gmail.modify' = any(a.scopes)`
    await Promise.all(users.map(u => tickUser(u.userId)))
  }
  void run()
  setInterval(() => void run(), POLL_MS)
  log.info({ pollMs: POLL_MS }, 'worker started')
}

/** The user's local time zone, from their Google Calendar settings. */
export async function syncTimezone(userId: string) {
  try {
    const cal = google.calendar({ version: 'v3', auth: await googleFor(userId) })
    const tz = (await cal.settings.get({ setting: 'timezone' })).data.value
    if (tz) await sql`update users set tz = ${tz} where id = ${userId}`
  } catch (err) {
    log.warn({ err, userId }, 'timezone sync failed')
  }
}
