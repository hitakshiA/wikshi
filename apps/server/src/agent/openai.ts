import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { sql } from '../db.ts'
import { config } from '../config.ts'
import { open, seal } from '../crypto.ts'
import { log } from '../log.ts'
import { toolName, type Session, type TurnEvents } from './wikshi.ts'
import type { Brain } from './brain.ts'

// Sign in with ChatGPT (local, open-source Wikshi only): the user's own ChatGPT
// plan runs Wikshi. OAuth with PKCE against auth.openai.com using the
// dynamic agent client, then the Responses API (streaming, store:false) with
// Wikshi's own tools as function tools.

const AUTH = 'https://auth.openai.com/api/accounts/authorize'
const TOKEN = 'https://auth.openai.com/api/accounts/oauth/token'
const API = 'https://api.openai.com/v1'
const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct'

/** Loopback redirect on 127.0.0.1 (required), same port as Wikshi. */
export const chatgptRedirect = () => `http://127.0.0.1:${config.PORT}/auth/callback`

async function kv<T>(key: string): Promise<T | null> {
  const [r] = await sql<{ value: T }[]>`select value from app_kv where key = ${key}`
  return r?.value ?? null
}
async function setKv(key: string, value: unknown) {
  await sql`insert into app_kv (key, value) values (${key}, ${sql.json(value as never)}) on conflict (key) do update set value = excluded.value, updated_at = now()`
}

/** A stable, opaque id for this Wikshi install. */
async function hostId() {
  const k = await kv<string>('chatgpt-host-id')
  if (k) return k
  const id = `urn:uuid:${randomUUID()}`
  await setKv('chatgpt-host-id', id)
  return id
}

export async function chatgptAuthUrl(state: string) {
  const verifier = randomBytes(32).toString('base64url')
  const issued = await kv<string>('chatgpt-client-id')
  const url = new URL(AUTH)
  const params: Record<string, string> = {
    response_type: 'code', client_id: issued ?? 'dynamic_agent_client', redirect_uri: chatgptRedirect(), scope: SCOPE,
    resource: `${API}`, state, nonce: randomBytes(16).toString('base64url'), ext_agent_host_id: await hostId(),
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  }
  if (!issued) params.agent_name_hint = 'Wikshi'
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
  return { url: url.toString(), verifier }
}

interface Tok { access_token: string; refresh_token?: string; id_token?: string; expires_in?: number; scope?: string; client_id?: string }

async function tokenCall(body: Record<string, string>): Promise<Tok> {
  const res = await fetch(TOKEN, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(body) })
  const t = await res.json().catch(() => ({})) as Tok & { error?: string | { message?: string; code?: string }; error_description?: string }
  if (!res.ok || !t.access_token) log.warn({ status: res.status, body: JSON.stringify(t).slice(0, 400), grant: body.grant_type }, 'chatgpt token error')
  if (typeof t.error === 'object') t.error = t.error?.code ?? t.error?.message
  if (!res.ok || !t.access_token) throw Object.assign(new Error(`chatgpt token: ${t.error_description ?? t.error ?? res.status}`), { code: t.error })
  return t
}

/** The client id OpenAI issued during the first sign-in (from the code response or the id token's audience). */
function issuedClient(t: Tok, fromQuery?: string) {
  if (fromQuery && fromQuery !== 'dynamic_agent_client') return fromQuery
  if (t.client_id) return t.client_id
  try {
    const aud = JSON.parse(Buffer.from(t.id_token!.split('.')[1]!, 'base64url').toString()).aud
    return Array.isArray(aud) ? aud[0] : aud
  } catch { return null }
}

export async function finishChatgpt(userId: string, code: string, verifier: string, clientIdFromQuery?: string) {
  // keep the issued client id before the exchange: a failed code must not cost a new registration next time
  if (clientIdFromQuery && clientIdFromQuery !== 'dynamic_agent_client' && !(await kv<string>('chatgpt-client-id'))) await setKv('chatgpt-client-id', clientIdFromQuery)
  const issued = (await kv<string>('chatgpt-client-id')) ?? clientIdFromQuery ?? 'dynamic_agent_client'
  const t = await tokenCall({ grant_type: 'authorization_code', client_id: issued, code, code_verifier: verifier, redirect_uri: chatgptRedirect(), resource: API })
  if (!t.id_token) throw new Error('ChatGPT did not return an identity token')
  if (t.scope && !t.scope.includes('chatgpt.tokens.use.direct')) throw new Error('ChatGPT plan usage was not granted')
  const cid = issuedClient(t, clientIdFromQuery)
  if (cid && !(await kv<string>('chatgpt-client-id'))) await setKv('chatgpt-client-id', cid)
  await sql`delete from accounts where user_id = ${userId} and provider = 'chatgpt'`
  await sql`insert into accounts (user_id, provider, external_id, scopes, access_sealed, refresh_sealed, access_expires_at)
    values (${userId}, 'chatgpt', ${`chatgpt:${userId}`}, ${(t.scope ?? SCOPE).split(' ')}, ${seal(t.access_token)}, ${t.refresh_token ? seal(t.refresh_token) : null},
            ${new Date(Date.now() + (t.expires_in ?? 3600) * 1000)})`
  await sql`update users set settings = settings || ${sql.json({ brain: 'chatgpt' } as never)} where id = ${userId}`
  // prove the plan can actually run Wikshi (usage limits, plan type)
  const models = await chatgptModels(t.access_token)
  log.info({ userId, models: models.slice(0, 8) }, 'chatgpt connected')
  let text = ''
  await respond({ kind: 'chatgpt', model: await chatgptModelFor(userId, t.access_token, 'basic', 'gpt-5.5-mini'), token: t.access_token } as Brain,
    { system: 'Reply with just: ok', input: [{ role: 'user', content: 'ok?' }], tools: [], onText: d => { text += d } })
  if (!/ok/i.test(text)) throw new Error(`ChatGPT answered "${text.slice(0, 60)}"`)
}

/** A fresh access token for the user's ChatGPT (refreshes and rotates as needed). */
export async function chatgptToken(userId: string): Promise<string | null> {
  const [a] = await sql<{ id: string; accessSealed: string; refreshSealed: string | null; accessExpiresAt: Date | null }[]>`
    select id, access_sealed, refresh_sealed, access_expires_at from accounts where user_id = ${userId} and provider = 'chatgpt' and status = 'active' limit 1`
  if (!a) return null
  if (!a.accessExpiresAt || a.accessExpiresAt.getTime() > Date.now() + 120_000 || !a.refreshSealed) return open(a.accessSealed)
  try {
    const t = await tokenCall({ grant_type: 'refresh_token', client_id: (await kv<string>('chatgpt-client-id')) ?? '', refresh_token: open(a.refreshSealed), resource: API })
    await sql`update accounts set access_sealed = ${seal(t.access_token)}, refresh_sealed = ${t.refresh_token ? seal(t.refresh_token) : a.refreshSealed},
      access_expires_at = ${new Date(Date.now() + (t.expires_in ?? 3600) * 1000)} where id = ${a.id}`
    return t.access_token
  } catch (err) {
    if ((err as { code?: string }).code === 'invalid_grant') await sql`update accounts set status = 'expired' where id = ${a.id}`
    throw err
  }
}

/** Models this ChatGPT account can use (slugs). */
export async function chatgptModels(token: string): Promise<string[]> {
  const r = await fetch(`${API}/models`, { headers: { Authorization: `Bearer ${token}` } })
  if (!r.ok) return []
  const j = await r.json() as { data?: { id?: string; slug?: string; visibility?: string }[] }
  return (j.data ?? []).filter(m => !m.visibility || m.visibility === 'list').map(m => m.slug ?? m.id ?? '').filter(Boolean)
}

/** Picks the account's model for a plan: Basic the smallest, Ultra the biggest. */
export async function chatgptModelFor(userId: string, token: string, tier: 'basic' | 'pro' | 'ultra', fallback: string) {
  const cached = await kv<{ at: number; models: string[] }>(`chatgpt-models:${userId}`)
  const models = cached && Date.now() - cached.at < 86_400_000 ? cached.models : await chatgptModels(token)
  if (!cached || cached.models !== models) await setKv(`chatgpt-models:${userId}`, { at: Date.now(), models })
  const gpt = models.filter(m => /^gpt/i.test(m))
  if (!gpt.length) return fallback
  const small = gpt.find(m => /mini|nano|fast/i.test(m)), big = gpt.find(m => /pro|max/i.test(m))
  const mid = gpt.find(m => m !== small && m !== big) ?? gpt[0]!
  return tier === 'basic' ? small ?? mid : tier === 'ultra' ? big ?? mid : mid
}

// ---- the agent loop on the Responses API ---------------------------------------------------
type AnyTool = SdkMcpToolDefinition<any>
type Item = Record<string, unknown>

const fnTools = (tools: AnyTool[]) => tools.map(t => ({
  type: 'function', name: t.name, description: t.description, strict: false,
  parameters: z.toJSONSchema(z.object(t.inputSchema), { io: 'input' }),
}))

async function callTool(tools: AnyTool[], name: string, args: string) {
  const t = tools.find(x => x.name === name)
  if (!t) return `unknown tool ${name}`
  try {
    const parsed = z.object(t.inputSchema).parse(JSON.parse(args || '{}'))
    const r = await t.handler(parsed, {}) as { content?: { type: string; text?: string }[] }
    return (r.content ?? []).map(c => c.text ?? '').join('\n') || 'done'
  } catch (err) { return `error: ${String((err as Error).message ?? err).slice(0, 300)}` }
}

/** One model response (streamed). Returns the output items. */
async function respond(brain: Brain, opts: { system: string; input: Item[]; tools: AnyTool[]; format?: Item; signal?: AbortSignal; onText?: (d: string) => void; onTool?: (n: string) => void }) {
  const res = await fetch(`${API}/responses`, {
    method: 'POST', signal: opts.signal,
    headers: { Authorization: `Bearer ${brain.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: brain.model, instructions: opts.system, input: opts.input, ...(opts.tools.length ? { tools: fnTools(opts.tools) } : {}), ...(opts.format ? { text: { format: opts.format } } : {}), store: false, stream: true, include: ['reasoning.encrypted_content'] }),
  })
  if (!res.ok || !res.body) throw new Error(`ChatGPT ${res.status}: ${(await res.text()).slice(0, 300)}`)
  const out: Item[] = []
  let buf = ''
  const dec = new TextDecoder()
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true })
    let i
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, i); buf = buf.slice(i + 2)
      const data = raw.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('')
      if (!data || data === '[DONE]') continue
      const e = JSON.parse(data) as { type: string; delta?: string; item?: Item; response?: { error?: { code?: string; message?: string } } }
      if (e.type === 'response.output_text.delta' && e.delta) opts.onText?.(e.delta)
      else if (e.type === 'response.output_item.added' && e.item?.type === 'function_call') opts.onTool?.(String(e.item.name))
      else if (e.type === 'response.output_item.done' && e.item) out.push(e.item)
      else if (e.type === 'response.failed') throw new Error(`ChatGPT: ${e.response?.error?.code ?? 'failed'} ${e.response?.error?.message ?? ''}`.trim())
    }
  }
  return out
}

/** Runs the tool loop until the model answers without calling tools. */
async function loop(brain: Brain, system: string, history: Item[], tools: AnyTool[], maxTurns: number, ev?: TurnEvents, signal?: AbortSignal) {
  let last = ''
  for (let turn = 0; turn < maxTurns; turn++) {
    let text = ''
    const out = await respond(brain, { system, input: history, tools, signal, onText: d => { text += d; ev?.text(d) }, onTool: n => ev?.toolStart(toolName(n)) })
    history.push(...out)
    const calls = out.filter(o => o.type === 'function_call')
    if (!calls.length) { last = text; return { ok: true, result: last } }
    if (text) ev?.narrationEnded()
    for (const c of calls) history.push({ type: 'function_call_output', call_id: c.call_id, output: await callTool(tools, String(c.name), String(c.arguments ?? '{}')) })
  }
  return { ok: false, result: 'error_max_turns' }
}

export async function openaiJob(o: { userId: string; brain: Brain; system: string; tools: AnyTool[]; maxTurns: number; prompt: string }) {
  try {
    return await loop(o.brain, o.system, [{ role: 'user', content: o.prompt }], o.tools, o.maxTurns)
  } catch (err) {
    log.warn({ err: String(err) }, 'chatgpt job failed')
    return { ok: false, result: String((err as Error).message ?? err) }
  }
}

export async function openaiSession(o: { userId: string; brain: Brain; system: string; tools: AnyTool[]; maxTurns: number }): Promise<Session> {
  const history: Item[] = []
  let idleSince = Date.now(), busy = false, closed = false
  return {
    get idleSince() { return busy ? Date.now() : idleSince },
    async turn(content, events, signal) {
      if (closed) return { ok: false }
      busy = true
      history.push({ role: 'user', content })
      try {
        const brain = { ...o.brain, token: (await chatgptToken(o.userId)) ?? o.brain.token }
        const r = await loop(brain, o.system, history, o.tools, o.maxTurns, events, signal)
        return { ok: r.ok }
      } catch (err) {
        if (!signal.aborted) log.warn({ err: String(err) }, 'chatgpt turn failed')
        return { ok: false }
      } finally {
        busy = false; idleSince = Date.now()
        // keep the conversation bounded, cutting only at the start of a user turn
        if (history.length > 80) {
          let cut = history.length - 60
          while (cut < history.length && history[cut]!.role !== 'user') cut++
          history.splice(0, cut)
        }
      }
    },
    close() { closed = true },
  }
}

/** Schema-shaped JSON from ChatGPT (structured outputs). */
export async function chatgptStructured<S extends z.ZodType>(brain: Brain, system: string, input: string, schema: S): Promise<z.infer<S>> {
  let text = ''
  await respond(brain, { system, input: [{ role: 'user', content: input }], tools: [], onText: d => { text += d },
    format: { type: 'json_schema', name: 'output', strict: false, schema: z.toJSONSchema(schema, { io: 'input' }) } })
  return schema.parse(JSON.parse(text))
}
