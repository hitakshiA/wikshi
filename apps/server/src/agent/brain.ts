import { join } from 'node:path'
import { sql } from '../db.ts'
import { config } from '../config.ts'
import { open } from '../crypto.ts'
import { planOf, isLocal, type Plan } from '../plans/plans.ts'

// Which AI runs Wikshi for a user.
// - hosted Wikshi: always Wikshi's own Anthropic key, on the user's plan's model.
// - local Wikshi (you run it yourself): your own account if you signed in with
//   one: Claude (the Claude Code login on this machine), OpenRouter, or ChatGPT.

export type BrainKind = 'wikshi' | 'claude' | 'openrouter' | 'chatgpt'

export interface Brain {
  kind: BrainKind
  plan: Plan
  /** model id for this brain */
  model: string
  /** the user's own account pays: no Wikshi allowance applies */
  own: boolean
  /** env for the Agent SDK's process (Claude-family brains) */
  env: Record<string, string | undefined>
  /** OpenAI access token (chatgpt) */
  token?: string
}

const AGENT_HOME = process.env.WIKSHI_AGENT_HOME ?? join(process.env.TMPDIR ?? '/tmp', 'wikshi-agent')
const base = { PATH: process.env.PATH, HOME: process.env.HOME }

/** OpenRouter model slugs for the Claude models each plan uses. */
export const openrouterModel = (claude: string) => `anthropic/${claude.replace(/^claude-(\w+)-(\d+)-(\d+)$/, 'claude-$1-$2.$3')}`

export async function sealedCred(userId: string, provider: 'openrouter' | 'chatgpt') {
  const [a] = await sql<{ accessSealed: string | null }[]>`
    select access_sealed from accounts where user_id = ${userId} and provider = ${provider} and status = 'active' limit 1`
  return a?.accessSealed ? open(a.accessSealed) : null
}

export async function brainKindOf(userId: string): Promise<BrainKind> {
  if (!isLocal()) return 'wikshi'
  const [u] = await sql<{ settings: { brain?: BrainKind } }[]>`select settings from users where id = ${userId}`
  return u?.settings?.brain ?? (config.ANTHROPIC_API_KEY ? 'wikshi' : 'claude')
}

export async function brainFor(userId: string): Promise<Brain> {
  const plan = await planOf(userId)
  const kind = await brainKindOf(userId)
  if (kind === 'claude') {
    // the Claude Code login on this machine (`claude` → /login); never an API key
    // (Claude Code keys its keychain entry by config dir, so the default dir must stay unset to find the login)
    return { kind, plan, model: plan.claude, own: true, env: { ...base, USER: process.env.USER, LOGNAME: process.env.LOGNAME, ...(process.env.CLAUDE_CONFIG_DIR ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } : {}) } }
  }
  if (kind === 'openrouter') {
    const key = await sealedCred(userId, 'openrouter')
    if (!key) throw new Error('OpenRouter is not connected')
    return { kind, plan, model: openrouterModel(plan.claude), own: true,
      env: { ...base, CLAUDE_CONFIG_DIR: AGENT_HOME, ANTHROPIC_BASE_URL: 'https://openrouter.ai/api', ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_API_KEY: '' } }
  }
  if (kind === 'chatgpt') {
    const { chatgptToken, chatgptModelFor } = await import('./openai.ts')
    const token = await chatgptToken(userId)
    if (!token) throw new Error('ChatGPT is not connected')
    return { kind, plan, model: await chatgptModelFor(userId, token, plan.id, plan.openai), own: true, env: base, token }
  }
  return { kind: 'wikshi', plan, model: plan.claude, own: false, env: { ...base, ANTHROPIC_API_KEY: config.ANTHROPIC_API_KEY, CLAUDE_CONFIG_DIR: AGENT_HOME } }
}

/** Haiku can run without thinking (fastest for voice); Sonnet 5.5 and Opus 5.5 reject that, so they think adaptively at low effort. */
export const thinkingFor = (model: string) => (/haiku/.test(model) ? { type: 'disabled' as const } : { type: 'adaptive' as const })
