import { sql } from '../db.ts'
import { config } from '../config.ts'
import { log } from '../log.ts'

// Anyone can sign up, and every user's AI and speech runs on the operator's
// credits, so each user has a daily allowance (env-tunable; the shared demo
// account gets more) and agent work is rationed across the whole server
// (each agent run is its own process).

import { brainKindOf } from './brain.ts'
import { planOf } from '../plans/plans.ts'

/** Basic's allowance can be tuned by env; Pro and Ultra scale from their plan. */
const AI_CENTS = Number(process.env.DAILY_AI_CENTS ?? 300) // $3 a day
const STT_SECONDS = Number(process.env.DAILY_STT_SECONDS ?? 1800) // 30 minutes of talking a day
const DEMO_FACTOR = 5

async function factor(userId: string) {
  const [u] = await sql<{ email: string }[]>`select email from users where id = ${userId}`
  return u?.email.toLowerCase() === config.DEMO_ACCOUNT_EMAIL.toLowerCase() ? DEMO_FACTOR : 1
}

export async function addCents(userId: string, cents: number) {
  if (!(cents > 0)) return
  await sql`insert into budget (user_id, day, llm_cents) values (${userId}, current_date, ${cents})
    on conflict (user_id, day) do update set llm_cents = budget.llm_cents + excluded.llm_cents`
}

/** What's left of today's AI allowance, in cents (≤ 0 means stop). */
export async function aiLeft(userId: string) {
  if ((await brainKindOf(userId)) !== 'wikshi') return Infinity // their own account pays
  const plan = await planOf(userId)
  const cap = plan.id === 'basic' ? AI_CENTS : plan.dailyCents
  const [b] = await sql<{ c: string | null }[]>`select llm_cents::text as c from budget where user_id = ${userId} and day = current_date`
  return cap * (await factor(userId)) - Number(b?.c ?? 0)
}
export async function sttLeft(userId: string) {
  const [b] = await sql<{ s: number }[]>`select stt_seconds as s from budget where user_id = ${userId} and day = current_date`
  return STT_SECONDS * (await factor(userId)) - (b?.s ?? 0)
}

// ---- server-wide rationing of agent processes ----------------------------------------------
const MAX_JOBS = Number(process.env.MAX_AGENT_JOBS ?? 3)
let running = 0
const waiting: (() => void)[] = []
/** Runs fn when an agent-job slot is free (background work queues; it never fails for lack of a slot). */
export async function withJobSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (running >= MAX_JOBS) await new Promise<void>(r => waiting.push(r))
  running++
  try { return await fn() } finally {
    running--
    waiting.shift()?.()
  }
}
export const MAX_LIVE_SESSIONS = Number(process.env.MAX_LIVE_SESSIONS ?? 20)

export function logOver(userId: string, what: string) {
  log.warn({ userId, what }, 'daily allowance used up')
}
