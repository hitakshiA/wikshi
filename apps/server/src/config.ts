import { z } from 'zod'

// Every setting comes from the environment (12-factor). Startup fails fast
// with a readable list of what's missing.
const Env = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(8787),
  HOST: z.string().default('0.0.0.0'),
  ROLE: z.enum(['web', 'worker', 'all']).default('all'),
  PUBLIC_BASE_URL: z.url(),
  GLASSES_APP_URL: z.url(),
  DATABASE_URL: z.string().min(1),
  TOKEN_ENC_KEY: z.string().min(40),
  SESSION_SECRET: z.string().min(32),

  GOOGLE_CLOUD_PROJECT_ID: z.string().min(1),
  GOOGLE_OAUTH_CLIENT_ID: z.string().min(1),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().min(1),
  /** projects/<id>/topics/<name>: Gmail push (real-time mail); without it Wikshi polls */
  GOOGLE_PUBSUB_TOPIC: z.string().optional(),
  /** secret in the push subscription URL (?token=) */
  GMAIL_PUSH_TOKEN: z.string().optional(),

  /** required for hosted Wikshi; optional locally when you sign in with your own account */
  ANTHROPIC_API_KEY: z.string().default(''),
  ANTHROPIC_MODEL: z.string().default('claude-sonnet-5-5'),
  ANTHROPIC_FAST_MODEL: z.string().default('claude-haiku-5-5'),
  DEEPGRAM_API_KEY: z.string().min(1),
  RESEND_API_KEY: z.string().optional(),
  PERSONA_FROM_DOMAIN: z.string().default('wikshi.xyz'),

  /** The ONLY Google account that may ever be bound to judge/demo mode. */
  DEMO_ACCOUNT_EMAIL: z.email(),

  /** hosted: Wikshi's own keys for everyone. local: you run Wikshi yourself and can sign in with your own ChatGPT, OpenRouter or Claude account. */
  WIKSHI_MODE: z.enum(['hosted', 'local']).default('hosted'),
})

const parsed = Env.safeParse(process.env)
if (!parsed.success) {
  const lines = parsed.error.issues.map(i => `  - ${i.path.join('.')}: ${i.message}`)
  console.error(`Invalid environment:\n${lines.join('\n')}`)
  process.exit(1)
}

export const config = {
  ...parsed.data,
  googleRedirectUri: new URL('/oauth/google/callback', parsed.data.PUBLIC_BASE_URL).toString(),
  isProd: parsed.data.NODE_ENV === 'production',
}
export type Config = typeof config
