import { sql } from '../db.ts'
import { config } from '../config.ts'

// Wikshi's plans. Basic is free and runs on Claude Haiku with every feature
// Wikshi has today. Pro (Sonnet) and Ultra (Opus) are shown in setup with their
// prices and the extra features they'll bring; they unlock when billing ships.
// On a local Wikshi where the user brings their own ChatGPT, OpenRouter or
// Claude account, every plan is open: it's their own usage.

export type PlanId = 'basic' | 'pro' | 'ultra'

export interface Plan {
  id: PlanId
  name: string
  price: string
  brain: string
  /** Anthropic model id used by hosted Wikshi (and by Claude sign-in / OpenRouter locally) */
  claude: string
  /** OpenAI model used with Sign in with ChatGPT */
  openai: string
  blurb: string
  features: string[]
  /** daily AI allowance on hosted Wikshi, in cents */
  dailyCents: number
}

export const PLANS: Record<PlanId, Plan> = {
  basic: {
    id: 'basic', name: 'Basic', price: 'Free', brain: 'Claude Haiku', claude: 'claude-haiku-5-5', openai: 'gpt-5.5-mini',
    blurb: 'Everything Wikshi does today, fast.',
    features: [
      'One tap runs a job across Google Workspace and Notion',
      'Replies in your voice, with the file shared as it sends',
      'Times to meet, invites and clashes, handled from the lens',
      'Briefs before every meeting, a morning plan and an end-of-day wrap',
      'Reminders on your lens, follow-ups when someone goes quiet',
      'Notion rows, pages, comments and tasks, updated by voice',
      'Every action checked in the app it changed, with undo',
    ],
    dailyCents: 300,
  },
  pro: {
    id: 'pro', name: 'Pro', price: '$20/mo', brain: 'Claude Sonnet', claude: 'claude-sonnet-5-5', openai: 'gpt-5.5',
    blurb: 'Sharper drafts and deeper briefs for a full calendar.',
    features: [
      'Everything in Basic, written by a stronger model',
      'Deep briefs: every thread, doc and Notion page about a meeting',
      'Weekly review and a Monday plan in your Notion',
      'Inbox rules you teach by voice ("always archive receipts")',
      'Follow-ups that keep chasing until there\'s an answer',
      '5× the daily allowance',
    ],
    dailyCents: 1500,
  },
  ultra: {
    id: 'ultra', name: 'Ultra', price: '$60/mo', brain: 'Claude Opus', claude: 'claude-opus-5-5', openai: 'gpt-5.5-pro',
    blurb: 'Delegate, not just decide.',
    features: [
      'Everything in Pro, on the most capable model',
      'Delegate mode: pre-approved routines run without a tap (always with undo)',
      'Relationship memory: who matters, what you owe them, when you last spoke',
      'Shared with an assistant or EA, with their own lens',
      'Research across the web for any meeting or deal',
      '20× the daily allowance',
    ],
    dailyCents: 6000,
  },
}

/** Hosted Wikshi runs on our keys; only Basic is open until billing ships. */
export const isLocal = () => config.WIKSHI_MODE === 'local'
export const planOpen = (id: PlanId) => id === 'basic' || isLocal()

export async function planOf(userId: string): Promise<Plan> {
  const [u] = await sql<{ settings: { plan?: PlanId } }[]>`select settings from users where id = ${userId}`
  const id = u?.settings?.plan
  return id && PLANS[id] && planOpen(id) ? PLANS[id] : PLANS.basic
}
