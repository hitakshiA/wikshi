import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { PlanStep } from '@wikshi/shared'
import type { SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { method, isRead, scopeParams, scopeResult, shape, SERVICES, type Service } from './google.ts'
import { PLAYBOOKS } from './playbooks.ts'
import { upsertCard } from '../../cards.ts'
import { fileMeta } from '../../google/drive.ts'
import { buildForward } from '../../google/more.ts'
import { notionTools, allowedNotion } from '../../notion/agentServer.ts'
import { callNotion, notionToken } from '../../notion/mcp.ts'
import { progress } from '../progress.ts'
import { log } from '../../log.ts'
import { sql } from '../../db.ts'
import { fmtSlot } from '../../google/calendar.ts'
import { getSettings } from '../../settings.ts'

// The agent's hands. Two general Google tools (read anything; propose any change), the playbooks
// that teach each API, Notion's own tools, and the existing Wikshi tools that carry real judgment
// (drafting in the user's voice, finding slots across time zones, briefs, reminders, the lens).
// Every change is a step on a card: nothing runs until the user taps it.

type Out = { content: { type: 'text'; text: string }[]; details: Record<string, unknown> }
const text = (t: string): Out => ({ content: [{ type: 'text', text: t }], details: {} })
const APP: Record<string, string> = { gmail: 'Gmail', calendar: 'Calendar', drive: 'Drive', docs: 'Docs', sheets: 'Sheets', slides: 'Slides', tasks: 'Tasks', people: 'Contacts' }
const first = (e: string) => e.split('@')[0]!.split(/[._-]/)[0]!.replace(/^[a-z]/, c => c.toUpperCase())
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** The Wikshi tools that stay, as pi tools (their zod schemas become JSON Schema). */
export function fromSdk(tools: SdkMcpToolDefinition<any>[]): AgentTool<any>[] {
  return tools.map(t => ({
    name: t.name, label: t.name, description: t.description,
    parameters: z.toJSONSchema(z.object(t.inputSchema), { io: 'input' }) as never,
    execute: async (_id: string, args: unknown) => {
      const parsed = z.object(t.inputSchema).parse(args ?? {})
      const r = await t.handler(parsed, {}) as { content?: { type: string; text?: string }[]; isError?: boolean }
      const out = (r.content ?? []).map(c => c.text ?? '').join('\n')
      if (r.isError) throw new Error(out || `${t.name} failed`)
      return text(out)
    },
  }))
}

type Mail = { to?: string[]; cc?: string[]; bcc?: string[]; subject?: string; body?: string; replyTo?: string; forward?: string; attach?: ({ driveFileId: string } | { messageId: string; attachmentId: string })[] }

/** A Gmail message the agent asked for, as the send/draft step the rest of Wikshi already knows. */
async function mailStep(userId: string, m: Mail, draft: boolean): Promise<{ step: PlanStep; kind: 'reply' | 'forward' | 'new' }> {
  const to = (m.to ?? []).map(s => s.trim()).filter(Boolean)
  const bad = [...to, ...(m.cc ?? []), ...(m.bcc ?? [])].filter(e => !EMAIL.test(e))
  if (!to.length || bad.length) throw new Error(`mail.to needs email addresses${bad.length ? ` (not addresses: ${bad.join(', ')})` : ''}: look them up first`)
  const gmail = await method(userId, 'gmail', 'users.messages.get')
  // a message id or a thread id: either finds the conversation
  const msgOf = async (id: string) => {
    const r = await gmail({ userId: 'me', id, format: 'metadata', metadataHeaders: ['Message-ID', 'Subject'] }).catch(() => null)
    if (r) return r.data as { threadId: string; payload?: { headers?: { name: string; value: string }[] } }
    const t = await (await method(userId, 'gmail', 'users.threads.get'))({ userId: 'me', id, format: 'metadata', metadataHeaders: ['Message-ID', 'Subject'] })
    return ((t.data as { messages?: unknown[] }).messages ?? []).at(-1) as { threadId: string; payload?: { headers?: { name: string; value: string }[] } }
  }
  const hdr = (x: { payload?: { headers?: { name: string; value: string }[] } }, n: string) => x.payload?.headers?.find(h => h.name.toLowerCase() === n.toLowerCase())?.value ?? ''
  if (m.forward) {
    if (draft) throw new Error('forwarding goes out as a send, not a draft')
    const src = await msgOf(m.forward)
    const fw = await buildForward(userId, src.threadId, { to, cc: m.cc, note: m.body })
    return { step: { ...fw.step, ...(m.bcc?.length ? { bcc: m.bcc } : {}) } as PlanStep, kind: 'forward' }
  }
  if (!m.subject && !m.replyTo) throw new Error('mail.subject is needed for a new email')
  if (!m.body) throw new Error('mail.body is needed')
  const files: { messageId: string; attachmentId: string; name: string; mimeType: string }[] = []
  const driveFiles: { fileId: string; name: string }[] = []
  for (const a of m.attach ?? []) {
    if ('driveFileId' in a) {
      const f = await fileMeta(userId, a.driveFileId)
      driveFiles.push({ fileId: f.id, name: /vnd\.google-apps/.test(f.mimeType) ? `${f.name}.pdf` : f.name })
    } else {
      const full = (await gmail({ userId: 'me', id: a.messageId, format: 'full' })).data as { payload?: unknown }
      const find = (p: { filename?: string; mimeType?: string; body?: { attachmentId?: string }; parts?: unknown[] } | undefined): { name: string; mimeType: string } | null => {
        if (!p) return null
        if (p.body?.attachmentId === a.attachmentId && p.filename) return { name: p.filename, mimeType: p.mimeType ?? 'application/octet-stream' }
        for (const c of (p.parts ?? []) as never[]) { const hit = find(c); if (hit) return hit }
        return null
      }
      const f = find(full.payload as never)
      if (!f) throw new Error(`no attachment ${a.attachmentId} on message ${a.messageId}`)
      files.push({ messageId: a.messageId, attachmentId: a.attachmentId, ...f })
    }
  }
  if (draft && (files.length || driveFiles.length)) throw new Error("a draft can't carry attachments here: send it, or draft it without")
  let threadId = '', inReplyTo: string | undefined, subject = m.subject ?? ''
  if (m.replyTo) {
    const src = await msgOf(m.replyTo)
    threadId = src.threadId
    inReplyTo = hdr(src, 'Message-ID') || undefined
    subject = subject || hdr(src, 'Subject')
  }
  const base = { threadId, to, ...(m.cc?.length ? { cc: m.cc } : {}), subject, body: m.body, ...(inReplyTo ? { inReplyTo } : {}) }
  const step: PlanStep = draft ? { kind: 'gmail.draft', ...base } : { kind: 'gmail.send', ...base, ...(m.bcc?.length ? { bcc: m.bcc } : {}), ...(files.length ? { files } : {}), ...(driveFiles.length ? { driveFiles } : {}) }
  return { step, kind: m.replyTo ? 'reply' : 'new' }
}

/** The people a call reaches, read from the call itself (never from the agent's summary). */
function reachOf(body: Record<string, unknown> | undefined) {
  const b = (body ?? {}) as { attendees?: { email?: string }[]; emailAddress?: string; type?: string }
  return [...(b.attendees ?? []).map(a => a.email ?? ''), b.emailAddress ?? '', b.type === 'anyone' ? 'anyone with the link' : ''].filter(Boolean)
}

const NEEDS_BODY = /^(insert|create|update|patch|modify|batchUpdate|append|copy|createContact|updateContact|batchModify)$/

export function coreTools(userId: string): AgentTool<any>[] {
  const googleRead: AgentTool<any> = {
    name: 'google_read', label: 'Google',
    description: `Call any read method of a Google API (get, list, export, search) and get the result as compact JSON. service: ${Object.keys(SERVICES).join(' | ')}. method: the dotted path, e.g. "users.threads.list". params: the method's parameters in the googleapis Node client's shape (use fields= and maxResults to keep results small). The playbooks list the useful methods.`,
    parameters: { type: 'object', properties: { service: { type: 'string', enum: Object.keys(SERVICES) }, method: { type: 'string' }, params: { type: 'object' } }, required: ['service', 'method'] } as never,
    execute: async (_id, p: { service: Service; method: string; params?: Record<string, unknown> }) => {
      if (!isRead(p.service, p.method)) throw new Error(`${p.method} changes things: use google_write`)
      progress(userId, `${APP[p.service] ?? p.service} · ${p.method.split('.').slice(-2).join(' ')}`)
      const fn = await method(userId, p.service, p.method)
      const r = await fn(await scopeParams(userId, p.service, p.method, p.params ?? {}))
      return text(shape(await scopeResult(userId, p.service, p.method, r.data)))
    },
  }

  const googleWrite: AgentTool<any> = {
    name: 'google_write', label: 'Google change',
    description: `Propose any change in Google Workspace: any method that creates, updates, deletes, sends or moves (insert, patch, update, delete, modify, batchUpdate, append, copy, trash, send). It does NOT run now: it becomes a card the user approves with a tap, and everything you propose for one request lands on the same card, in order.
params = path and query parameters (ids, sendUpdates, conferenceDataVersion...). body = the request body (what the API calls requestBody), required whenever the method sends content. media = {mimeType, body} for file content (a new Doc from markdown). summary = one short line, exactly what changes, as the user will read it on the lens ("Move Vendor sync to Thu 4 pm, Kevin notified"); when a value changes, write it old → new ("Brightline Stage: Pilot → Signed").
Gmail send/draft: method users.messages.send or users.drafts.create with mail = {to, cc?, bcc?, subject, body, replyTo?, forward?, attach?} instead of params/body (gmail playbook).
Examples:
{service:"calendar", method:"events.patch", params:{calendarId:"primary", eventId:"3k9…", sendUpdates:"all", conferenceDataVersion:1}, body:{attendees:[{email:"ops@arden.co"},{email:"ryan@arden.co"}], conferenceData:{createRequest:{requestId:"wk-7781", conferenceSolutionKey:{type:"hangoutsMeet"}}}}, summary:"Add Ryan and a Meet link to Vendor sync, both notified"}
{service:"sheets", method:"spreadsheets.values.update", params:{spreadsheetId:"1he…", range:"Pipeline!D7", valueInputOption:"USER_ENTERED"}, body:{values:[["Signed"]]}, summary:"Brightline Stage: Pilot → Signed"}
{service:"docs", method:"documents.batchUpdate", params:{documentId:"1mW…"}, body:{requests:[{replaceAllText:{containsText:{text:"$40k", matchCase:true}, replaceText:"$45k"}}]}, summary:"Arden proposal: $40k → $45k (1 place)"}
{service:"gmail", method:"users.messages.send", mail:{to:["claire@arden.co"], cc:["ryan@arden.co"], body:"Hi Claire, runway numbers by Friday. Emma", replyTo:"19a2…"}, summary:"Reply to Claire, cc Ryan: runway by Friday"}`,
    parameters: { type: 'object', properties: {
      service: { type: 'string', enum: Object.keys(SERVICES) }, method: { type: 'string' }, params: { type: 'object' }, body: { type: 'object' },
      media: { type: 'object', properties: { mimeType: { type: 'string' }, body: { type: 'string' } } },
      mail: { type: 'object', properties: { to: { type: 'array', items: { type: 'string' } }, cc: { type: 'array', items: { type: 'string' } }, bcc: { type: 'array', items: { type: 'string' } }, subject: { type: 'string' }, body: { type: 'string' }, replyTo: { type: 'string' }, forward: { type: 'string' }, attach: { type: 'array', items: { type: 'object' } } } },
      summary: { type: 'string' },
    }, required: ['service', 'method', 'summary'] } as never,
    execute: async (_id, p: { service: Service; method: string; params?: Record<string, unknown>; body?: Record<string, unknown>; media?: { mimeType: string; body: string }; mail?: Mail; summary: string }) => {
      if (!(p.service in SERVICES)) throw new Error(`unknown service ${p.service}`)
      if (isRead(p.service, p.method)) throw new Error(`${p.method} only reads: use google_read`)
      const summary = p.summary.trim().slice(0, 160)
      const isMail = p.service === 'gmail' && /^users\.(messages\.send|drafts\.create)$/.test(p.method)
      if (isMail) {
        if (!p.mail) throw new Error('give mail = {to, subject, body, ...} for a send or draft')
        const draft = p.method === 'users.drafts.create'
        const { step, kind } = await mailStep(userId, p.mail, draft)
        const s = step as Extract<PlanStep, { kind: 'gmail.send' }>
        const names = s.to.map(first).join(', ')
        const files = [...(s.files ?? []).map(f => f.name), ...(s.driveFiles ?? []).map(f => f.name)]
        await upsertCard(userId, `mail:${kind}:${s.threadId}:${s.to.join(',')}:${s.subject.toLowerCase().slice(0, 30)}`, {
          type: 'reply', priority: 65, risk: 'med', privacyLine: `${draft ? 'Draft' : kind === 'forward' ? 'Forward' : kind === 'reply' ? 'Reply' : 'Email'} to ${names}${draft ? '' : ' · send'}`,
          title: `${draft ? 'draft' : kind === 'forward' ? 'forward' : kind === 'reply' ? 'reply' : 'new email'} · ${names.slice(0, 28)}`,
          quote: s.subject, draft: kind === 'forward' ? `${p.mail.body ? `${p.mail.body}\n` : ''}Forwarding "${s.subject.replace(/^fwd?:\s*/i, '')}"${files.length ? ` with ${files.join(', ')}` : ''}` : s.body,
          readback: `to ${s.to.join(', ')}${s.cc?.length ? ` · cc ${s.cc.join(', ')}` : ''}${s.bcc?.length ? ` · bcc ${s.bcc.length}` : ''}${files.length ? ` · + ${files.join(', ')}` : ''}`,
          primary: { id: 'send', label: draft ? 'save draft' : kind === 'forward' ? 'forward' : 'send' }, variants: [], voiceEditable: kind !== 'forward', confidence: 0.85,
          personEmail: s.to[0], sources: s.threadId ? [{ kind: 'gmail', id: s.threadId }] : [],
        }, [step])
        return text(`card queued (NOT sent): ${draft ? 'draft' : kind} to ${s.to.join(', ')}${s.cc?.length ? `, cc ${s.cc.join(', ')}` : ''} | "${s.subject}"${files.length ? ` | with ${files.join(', ')}` : ''}${kind === 'forward' ? '' : ` | "${s.body.slice(0, 160)}"`}. Read it back and ask.`)
      }
      const last = p.method.split('.').at(-1) ?? ''
      const moves = last === 'update' && p.params && ('addParents' in p.params || 'removeParents' in p.params)
      if (NEEDS_BODY.test(last) && !(p.body && Object.keys(p.body).length) && !p.media && !moves) throw new Error(`${p.method} needs body (the request body)`)
      // fail now, not after the tap, when the method doesn't exist
      await method(userId, p.service, p.method)
      const step: PlanStep = { kind: 'api.call', service: p.service, method: p.method, ...(p.params ? { params: p.params } : {}), ...(p.body ? { body: p.body } : {}), ...(p.media ? { media: p.media } : {}), summary }
      const reach = reachOf(p.body)
      // a meeting's time comes from the call itself, never from the summary
      const start = (p.body as { start?: { dateTime?: string } } | undefined)?.start?.dateTime
      const [u] = start ? await sql<{ tz: string }[]>`select tz from users where id = ${userId}` : []
      const when = start && !Number.isNaN(new Date(start).getTime()) ? fmtSlot(new Date(start), u?.tz ?? 'UTC') : ''
      const key = createHash('sha1').update(JSON.stringify([p.service, p.method, p.params, p.body])).digest('hex').slice(0, 16)
      await upsertCard(userId, `api:${key}`, {
        type: p.service === 'calendar' ? 'conflict' : 'agent_question', priority: 60, risk: reach.length ? 'med' : 'low',
        privacyLine: summary, title: `${(APP[p.service] ?? p.service).toLowerCase()} · ${summary}`.slice(0, 40),
        draft: summary, readback: [when, reach.length ? `reaches ${reach.join(', ')}` : ''].filter(Boolean).join(' · ') || (APP[p.service] ?? p.service),
        primary: { id: 'do', label: 'do it' }, variants: [], voiceEditable: false, confidence: 0.85, sources: [],
      }, [step])
      return text(`card queued (not done yet): ${summary}${reach.length ? ` (reaches ${reach.join(', ')})` : ''}. Say it back in one breath and ask.`)
    },
  }

  const playbook: AgentTool<any> = {
    name: 'playbook', label: 'playbook',
    description: `How one app's API works here: the useful methods, their shapes and the gotchas. Read it before your first call to an app you haven't used in this conversation. Apps: ${Object.keys(PLAYBOOKS).join(', ')}.`,
    parameters: { type: 'object', properties: { app: { type: 'string', enum: Object.keys(PLAYBOOKS) } }, required: ['app'] } as never,
    execute: async (_id, p: { app: string }) => text(PLAYBOOKS[p.app] ?? `no playbook for ${p.app}`),
  }
  return [googleRead, googleWrite, playbook]
}

/** Notion's own tools behind one call (their full schemas are ~40k tokens: they load only when asked for).
 *  Reads run; writes become card steps like everything else. */
export async function notionCoreTools(userId: string): Promise<AgentTool<any>[]> {
  if (!(await notionToken(userId).catch(() => null))) return []
  const all = await notionTools(userId).catch(err => { log.warn({ err: String(err) }, 'notion tools unavailable'); return [] })
  // a stable order: tools listed differently between turns would break the prompt cache
  const tools = all.filter(t => allowedNotion(t.name, true)).sort((a, b) => a.name.localeCompare(b.name))
  if (!tools.length) return []
  const byName = new Map(tools.map(t => [t.name, t]))
  const isWrite = (n: string) => !/^notion-(search|fetch|get-|query-|list-)/.test(n)
  const index = tools.map(t => `${t.name}${isWrite(t.name) ? ' (change)' : ''}: ${(t.description ?? '').split(/(?<=\.)\s/)[0]!.slice(0, 140)}`).join('\n')
  return [
    { name: 'notion', label: 'Notion',
      description: `Call one of the user's Notion tools (their real workspace, pages they shared with Wikshi). Reads run now; changes become a card the user approves (give summary). Use notion_help for a tool's exact arguments before its first use. Tools:\n${index}`,
      parameters: { type: 'object', properties: { tool: { type: 'string', enum: [...byName.keys()] }, args: { type: 'object' }, summary: { type: 'string', description: 'for changes: one short line, exactly what changes' } }, required: ['tool'] } as never,
      execute: async (_id: string, p: { tool: string; args?: Record<string, unknown>; summary?: string }) => {
        if (!byName.has(p.tool)) throw new Error(`unknown Notion tool ${p.tool}`)
        const args = p.args ?? {}
        if (!isWrite(p.tool)) { progress(userId, `Notion · ${p.tool.replace(/^notion-/, '')}`); return text((await callNotion(userId, p.tool, args)).slice(0, 9000)) }
        const summary = (p.summary ?? 'Update Notion').slice(0, 160)
        const key = createHash('sha1').update(JSON.stringify([p.tool, args])).digest('hex').slice(0, 16)
        await upsertCard(userId, `notion:${key}`, {
          type: 'agent_question', priority: 58, risk: 'low', privacyLine: summary, title: `notion · ${summary}`.slice(0, 40),
          draft: summary, readback: 'Notion', primary: { id: 'do', label: 'do it' }, variants: [], voiceEditable: false, confidence: 0.85, sources: [],
        }, [{ kind: 'notion.call', tool: p.tool, args, summary }])
        return text(`card queued (not done yet): ${summary}`)
      } },
    { name: 'notion_help', label: 'Notion help', description: "A Notion tool's full description and exact arguments.",
      parameters: { type: 'object', properties: { tool: { type: 'string', enum: [...byName.keys()] } }, required: ['tool'] } as never,
      execute: async (_id: string, p: { tool: string }) => {
        const t = byName.get(p.tool)
        if (!t) throw new Error(`unknown Notion tool ${p.tool}`)
        return text(`${t.description ?? ''}\n\nArguments (JSON Schema): ${JSON.stringify(t.inputSchema).slice(0, 12000)}`)
      } },
  ] as AgentTool<any>[]
}

/** Reminders, follow-ups and tasks as steps: alone they happen at once (the user asked); asked for along
 *  with an email or a meeting they join that request's card, so "and follow up in 2 days" waits for the send. */
export function stepTools(userId: string): AgentTool<any>[] {
  const auto = { auto: true }
  const card = (key: string, line: string, step: PlanStep) => upsertCard(userId, key, {
    type: 'agent_question', priority: 50, risk: 'low', privacyLine: line, title: line.slice(0, 40), draft: line, readback: 'Wikshi',
    primary: { id: 'do', label: 'do it' }, variants: [], voiceEditable: false, confidence: 0.9, sources: [],
  }, [step], auto)
  return [
    { name: 'set_reminder', label: 'reminder', description: 'Remind the user on the lens at a time ("remind me at 4 to call Raj"; for "10 minutes before the Brightline call", get the start from calendar_events and subtract). No confirmation needed: they asked. Returns the time it will show; say it back in a few words.',
      parameters: { type: 'object', properties: { text: { type: 'string', description: 'what to remind them of, in their own words: keep every name, number and code they said' }, at: { type: 'string', description: 'ISO time with offset' }, link: { type: 'string' } }, required: ['text', 'at'] } as never,
      execute: async (_id: string, p: { text: string; at: string; link?: string }) => {
        const at = new Date(p.at)
        if (Number.isNaN(at.getTime())) throw new Error('at is not a valid ISO time')
        if (at.getTime() < Date.now() - 60_000) throw new Error('that time has passed: ask when')
        const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId}`
        await card(`rem:${p.text.toLowerCase().slice(0, 40)}:${at.toISOString()}`, `Reminder ${fmtSlot(at, u?.tz ?? 'UTC')}: ${p.text}`, { kind: 'reminder.set', text: p.text, at: at.toISOString(), ...(p.link ? { link: p.link } : {}) })
        return text(`reminder set for ${fmtSlot(at, u?.tz ?? 'UTC')}: "${p.text}"`)
      } },
    { name: 'follow_up', label: 'follow-up', description: "Watch for someone's answer: if they haven't replied in after_days, Wikshi drafts the nudge. For an email the user already sent, give its thread_id; for an email you're preparing in this same request, leave thread_id out and it follows that email once it's sent. No confirmation needed.",
      parameters: { type: 'object', properties: { thread_id: { type: 'string' }, person_email: { type: 'string' }, what: { type: 'string', description: 'what you are waiting for, short' }, after_days: { type: 'number' } }, required: ['person_email', 'what'] } as never,
      execute: async (_id: string, p: { thread_id?: string; person_email: string; what: string; after_days?: number }) => {
        if (!EMAIL.test(p.person_email)) throw new Error('person_email must be an email address')
        let thread = ''
        if (p.thread_id) {
          const [t] = await sql<{ gmailThreadId: string }[]>`select gmail_thread_id from threads where user_id = ${userId} and (gmail_thread_id = ${p.thread_id} or id::text = ${p.thread_id}) limit 1`
          thread = t?.gmailThreadId ?? p.thread_id
        }
        const days = p.after_days ?? (await getSettings(userId)).followUpDays
        await card(`fu:${p.person_email}:${p.what.toLowerCase().slice(0, 30)}`, `Follow up with ${first(p.person_email)} in ${days} day${days === 1 ? '' : 's'}: ${p.what}`, { kind: 'followup.watch', personEmail: p.person_email.toLowerCase(), what: p.what, afterDays: days, threadId: thread })
        return text(`following up: if ${p.person_email} hasn't answered in ${days} day${days === 1 ? '' : 's'}, a nudge will be ready${thread ? '' : ' (after the email in this request goes out)'}`)
      } },
    { name: 'create_task', label: 'task', description: "Add a task to the user's task home (their Notion task list, or Google Tasks without Notion). Fine without asking when they asked for it.",
      parameters: { type: 'object', properties: { title: { type: 'string' }, due: { type: 'string', description: 'ISO date' }, assignee: { type: 'string', description: 'a teammate to assign it to in Notion' } }, required: ['title'] } as never,
      execute: async (_id: string, p: { title: string; due?: string; assignee?: string }) => {
        await card(`task:${p.title.toLowerCase().slice(0, 50)}`, `Task: ${p.title}${p.due ? ` (due ${p.due.slice(0, 10)})` : ''}`, { kind: 'notion.createTask', title: p.title, ...(p.due ? { due: p.due } : {}), ...(p.assignee ? { assignee: p.assignee } : {}) })
        return text(`task "${p.title}" will be added${p.due ? `, due ${p.due.slice(0, 10)}` : ''}`)
      } },
  ] as AgentTool<any>[]
}
