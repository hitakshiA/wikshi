import { google } from 'googleapis'
import { OAuth2Client } from 'google-auth-library'
import { config } from '../config.ts'
import { sql } from '../db.ts'
import { seal, open } from '../crypto.ts'

// Google rate limits are per user per minute: retry reads with backoff instead
// of failing a sync or an agent step. Writes (send, share, book) are never
// retried automatically: a retried POST could do the thing twice.
google.options({
  retryConfig: {
    retry: 4,
    retryDelay: 1500,
    statusCodesToRetry: [[429, 429], [500, 599]],
    httpMethodsToRetry: ['GET', 'HEAD', 'OPTIONS'],
    noResponseRetries: 2,
  },
})

const REQUIRED = [
  { scope: 'https://www.googleapis.com/auth/gmail.modify', label: 'Gmail' },
  { scope: 'https://www.googleapis.com/auth/calendar', label: 'Calendar' },
  { scope: 'https://www.googleapis.com/auth/drive', label: 'Drive' },
]

export const GOOGLE_SCOPES = [
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/contacts',
  'https://www.googleapis.com/auth/contacts.other.readonly',
  'https://www.googleapis.com/auth/tasks',
]

export function oauthClient() {
  return new OAuth2Client({
    clientId: config.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: config.GOOGLE_OAUTH_CLIENT_SECRET,
    redirectUri: config.googleRedirectUri,
  })
}

export function authUrl(state: string, loginHint?: string) {
  return oauthClient().generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: true,
    scope: GOOGLE_SCOPES,
    state,
    ...(loginHint ? { login_hint: loginHint } : {}),
  })
}

/** Exchanges the code, verifies the ID token, upserts user + account. */
export async function completeOAuth(code: string) {
  const client = oauthClient()
  const { tokens } = await client.getToken(code)
  if (!tokens.id_token) throw new Error('no id_token')
  const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: config.GOOGLE_OAUTH_CLIENT_ID })
  const p = ticket.getPayload()
  if (!p?.email || !p.sub || !p.email_verified) throw new Error('unverified Google identity')
  const email = p.email.toLowerCase()

  const [user] = await sql<{ id: string }[]>`
    insert into users (email, name) values (${email}, ${p.name ?? null})
    on conflict (email) do update set name = coalesce(excluded.name, users.name)
    returning id`
  if (!user) throw new Error('user upsert failed')
  const seedOnly = (process.env.SEED_ONLY_EMAILS ?? 'hitakshia089@gmail.com').split(',').map(s => s.trim().toLowerCase()).includes(email)
  if (seedOnly) await sql`update users set settings = settings || '{"seedOnly": true}'::jsonb where id = ${user.id}`

  await sql`
    insert into accounts (user_id, provider, external_id, scopes, refresh_sealed, access_sealed, access_expires_at, status)
    values (${user.id}, 'google', ${p.sub}, ${(tokens.scope ?? '').split(' ')},
            ${tokens.refresh_token ? seal(tokens.refresh_token) : null},
            ${tokens.access_token ? seal(tokens.access_token) : null},
            ${tokens.expiry_date ? new Date(tokens.expiry_date) : null}, 'active')
    on conflict (provider, external_id) do update set
      user_id = excluded.user_id,
      scopes = excluded.scopes,
      refresh_sealed = coalesce(excluded.refresh_sealed, accounts.refresh_sealed),
      access_sealed = excluded.access_sealed,
      access_expires_at = excluded.access_expires_at,
      status = 'active'`
  // Google lets people untick boxes on the consent screen; Wikshi can't work without these
  const granted = new Set((tokens.scope ?? '').split(' '))
  const missing = REQUIRED.filter(r => !granted.has(r.scope)).map(r => r.label)
  return { userId: user.id, email, name: p.name ?? email, missing }
}

/** An authorised OAuth2 client for a user; refreshes and re-seals tokens. */
export async function googleFor(userId: string) {
  const [acct] = await sql<{ id: string; refreshSealed: string | null; accessSealed: string | null; accessExpiresAt: Date | null }[]>`
    select id, refresh_sealed, access_sealed, access_expires_at from accounts
    where user_id = ${userId} and provider = 'google' and status = 'active' limit 1`
  if (!acct?.refreshSealed) throw new Error('google not connected')
  const client = oauthClient()
  client.setCredentials({
    refresh_token: open(acct.refreshSealed),
    ...(acct.accessSealed ? { access_token: open(acct.accessSealed) } : {}),
    ...(acct.accessExpiresAt ? { expiry_date: acct.accessExpiresAt.getTime() } : {}),
  })
  client.on('tokens', t => {
    if (!t.access_token) return
    void sql`update accounts set access_sealed = ${seal(t.access_token)},
      access_expires_at = ${t.expiry_date ? new Date(t.expiry_date) : null}
      ${t.refresh_token ? sql`, refresh_sealed = ${seal(t.refresh_token)}` : sql``}
      where id = ${acct.id}`
  })
  return client
}
