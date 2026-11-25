import type { Card, PlanStep } from '@wikshi/shared'
import { sql } from '../db.ts'
import { upsertCard, screenActions } from '../cards.ts'
import { fmtSlot } from '../google/calendar.ts'
import { log } from '../log.ts'

// Reminders the wearer asked for ("remind me at 4 to call Raj", "remind me
// before the Brightline call to bring the numbers"). Wikshi keeps them; when
// one is due it becomes a card at the top of the queue and takes over the
// lens on every device sitting on Home. They asked for it, so it ignores the
// interruption budget and quiet hours. Done or snooze, by tap or voice.

export interface Reminder { id: string; text: string; dueAt: Date; link: string | null; status: string }

export async function createReminder(userId: string, r: { text: string; at: Date; link?: string; source?: string }) {
  const [row] = await sql<{ id: string }[]>`
    insert into reminders (user_id, text, due_at, link, source)
    values (${userId}, ${r.text}, ${r.at}, ${r.link ?? null}, ${r.source ?? 'voice'}) returning id`
  return row!.id
}

export async function openReminders(userId: string, limit = 10) {
  return sql<Reminder[]>`select id, text, due_at, link, status from reminders
    where user_id = ${userId} and status in ('open','shown') order by due_at limit ${limit}`
}

export async function cancelReminder(userId: string, id: string) {
  const r = await sql`update reminders set status = 'cancelled' where id = ${id} and user_id = ${userId} and status in ('open','shown') returning id`
  if (r.length) await sql`update cards set status = 'expired' where user_id = ${userId} and dedupe_key = ${`reminder:${id}`} and status in ('ready','shown','snoozed')`
  return r.length > 0
}

export async function finishReminder(userId: string, id: string) {
  await sql`update reminders set status = 'done' where id = ${id} and user_id = ${userId}`
}

export async function snoozeReminder(userId: string, id: string, minutes: number) {
  await sql`update reminders set status = 'open', due_at = now() + make_interval(mins => ${minutes}), shown_at = null where id = ${id} and user_id = ${userId}`
}

/** Due reminders become cards and take over the lens. Runs every 20 s for everyone (cheap: one indexed query). */
export async function showDueReminders() {
  const due = await sql<(Reminder & { userId: string; tz: string | null })[]>`
    select r.id, r.user_id, r.text, r.due_at, r.link, r.status, u.tz from reminders r join users u on u.id = r.user_id
    where r.status = 'open' and r.due_at <= now() order by r.due_at limit 50`
  for (const r of due) {
    try {
      const when = fmtSlot(r.dueAt, r.tz ?? 'UTC')
      const card: Omit<Card, 'id' | 'createdAt'> = {
        type: 'reminder', priority: 96, risk: 'low',
        privacyLine: 'Reminder · now',
        title: `reminder · ${when.toLowerCase()}`,
        draft: r.text, readback: r.link ? 'the link is on your phone' : undefined,
        primary: { id: 'done', label: 'done' }, variants: [{ id: 'alt0:in 10 min', label: 'in 10 min' }, { id: 'alt1:in an hour', label: 'in an hour' }],
        voiceEditable: false, confidence: 1, sources: [],
      }
      const done: PlanStep[] = [{ kind: 'reminder.done', id: r.id }]
      const snooze = (minutes: number, label: string) => ({ label, text: r.text, plan: [{ kind: 'reminder.snooze', id: r.id, minutes }] as PlanStep[], primaryLabel: 'snooze', readback: `back ${label}` })
      const cardId = await upsertCard(r.userId, `reminder:${r.id}`, card, done, { alternatives: [snooze(10, 'in 10 min'), snooze(60, 'in an hour')], link: r.link })
      await sql`update reminders set status = 'shown', shown_at = now() where id = ${r.id}`
      if (cardId) {
        const n = await screenActions.takeover(r.userId, cardId)
        log.info({ reminder: r.id, devices: n }, 'reminder due')
      }
    } catch (err) {
      log.warn({ err, reminder: r.id }, 'reminder card failed')
    }
  }
}

let timer: NodeJS.Timeout | undefined
export function startReminderClock() {
  if (timer) return
  timer = setInterval(() => void showDueReminders().catch(err => log.warn({ err: String(err) }, 'reminder clock failed')), 20_000)
  void showDueReminders().catch(() => {})
}
