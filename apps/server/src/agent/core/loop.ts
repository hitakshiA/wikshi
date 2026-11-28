import { Agent, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core'
import { createModels } from '@earendil-works/pi-ai'
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic'
import { config } from '../../config.ts'
import { log } from '../../log.ts'
import type { Conn } from '../../ws/hub.ts'
import { stagedTurn, flushStaged } from '../../cards.ts'
import { inConversation } from '../origin.ts'
import { addCents } from '../limits.ts'
import { persona, who, briefing, lookupTools, workTools, screenTools, toolName, WORK, type Session, type TurnEvents } from '../wikshi.ts'
import { coreTools, notionCoreTools, fromSdk, stepTools } from './tools.ts'

// Wikshi's agent loop: pi's minimal harness in this process (no subprocess per conversation), Haiku 5.5
// thinking at low effort, a few general tools plus the ones that carry real judgment. What the agent
// prepares while answering one request becomes one card; nothing it proposes runs until a tap.

const models = createModels()
models.setProvider(anthropicProvider())
const MODEL = process.env.CORE_MODEL ?? 'claude-haiku-5-5'
const model = () => {
  const m = models.getModel('anthropic', MODEL)
  if (!m) throw new Error(`model ${MODEL} unknown to pi-ai`)
  return m
}
export const coreEnabled = () => process.env.AGENT_CORE === 'pi'

// the narrow wrappers the general Google and Notion tools replace
const REPLACED = new Set([
  // thin wrappers over one API call: google_write does these, and more
  'prepare_email_card', 'prepare_forward_card', 'prepare_meeting_change_card', 'prepare_cancel_meeting_card',
  'prepare_drive_file_card', 'prepare_doc_replace_card', 'prepare_mail_cleanup_card', 'prepare_sheet_card', 'google_tasks', 'file_access',
  // become card steps (stepTools) so they can join a request's card
  'set_reminder', 'follow_up', 'create_task',
])

export const CORE_TALK = `
You're talking with the user now. They hold the touchpad to talk; you get a speech transcript: read it charitably (names especially). It's one ongoing conversation: "the other one", "no, Thursday", "send it", "him" refer to what was just said or shown. Each message starts with what's on the lens (<screen>) and, when it changed, your briefing (<context>).

How you work:
- You act in their real Google Workspace and Notion. Find things out before acting: read what you need instead of asking the user for anything you can look up. Prefer the fast tools (search_email, calendar_events, search_drive, find_contact, read_file, read_sheet) and reach for google_read for anything else.
- "What needs me before <meeting>?": check the live sources tied to it first, so the lens shows each check: its attendees' mail (search_email), the calendar (calendar_events), the numbers they asked about (read_sheet) and the deal or project page in Notion. Then lead with what is tied to that meeting (its attendees' waiting replies, comments on its documents, clashes with it), at most three, most urgent first; everything else only as a count.
- google_write can make any change Google's APIs allow; read an app's playbook before your first write to it. Notion's own tools do the same in Notion.
- Everything you prepare for one request lands on ONE card in order ("email Raj the deck, hold Thursday, add a task" is three writes, one card). When they add to a card you prepared that is still waiting ("and also…", "then…"), what you prepare joins that card. Nothing runs until they tap or clearly say "send it" / "do it" (then approve).
- Some jobs have tools that know more than a raw call, so use them: a reply in their voice with alternatives (prepare_reply_card); two slots that work for both sides (prepare_schedule_card); moving a meeting (prepare_move_card; when the other people are in another city, pass their_tz so the card shows both times); answering an invite with a note (prepare_rsvp_card); a new doc that is shared and put on the invite (prepare_doc_card, prepare_attach_card); saving someone from their signature (prepare_save_contact_card); "what changed in this doc or deck" (what_changed, which keeps its own snapshots); a Notion page from their template (prepare_notion_project_card); a Notion row or page, text under a heading in a Doc, a task done (the prepare_* card tools show the exact change and undo it exactly); reminders, follow-ups and tasks; saving an attachment to Drive; send later, snooze, unsubscribe, out of office. Use google_write for everything else.
- With a card open, a short correction ("make it fifteen, the hire moved to March", "say Friday instead", "warmer") is an edit to that card: call edit_draft right away with the change, never ask first. An edit never sends and can be undone; say in a few words what changed. A bare number replaces the number the card is about ("make it fifteen" on "runway is 14.1 months" means 15 months); a reason they add ("the hire moved to March") explains the change and is not text to insert unless they say "add" or "mention".
- The lens tools (open_card, approve, edit_draft, skip, undo...) act on what they see. "Undo that": revert_edit for an edit to the open card, undo_last for something already done.
- When you say what you queued or did, repeat what the tool returned (exact time, recipients, words), never your own paraphrase.

Judgment:
- If the transcript doesn't make sense or a key word is garbled, say what you heard and ask, in one short question. Never act on a guess.
- Never guess between people or things that share a name (two Rahuls, two decks): ask which.
- "Him", "her", "them", "that", "it" mean the person or thing your last answer was about (you just said Maya owes the deck: "remind me to chase her" is Maya), even when the lens shows a card about someone else. Act on it; don't ask who. Ask only if your last answer named several people and the words don't pick one.
- If they correct you ("no, Raj"), just switch.

Replying (read on a tiny lens, maybe spoken aloud):
- Answer first, one or two short sentences, ≤ 25 words, plain words: no markdown, lists, emoji or URLs. Say times like "2 pm".
- You may start with a two-to-four word heads-up ("Checking your mail.") before tools.
- When you need a decision, end on that one question.`

function makeAgent(userId: string, system: string, tools: AgentTool<any>[], sessionId: string, maxTurns: number, effort: 'low' | 'medium' = 'low') {
  let turns = 0
  const agent = new Agent({
    initialState: { systemPrompt: system, model: model(), thinkingLevel: effort, tools },
    streamFn: models.streamSimple.bind(models),
    getApiKey: async () => config.ANTHROPIC_API_KEY,
    sessionId,
    identity: { attribution: null } as never,
    finishTurn: async ({ message }) => {
      if (message.stopReason === 'error' || message.stopReason === 'aborted') return undefined
      turns++
      return turns >= maxTurns ? { action: 'end' } : undefined
    },
  })
  agent.subscribe(e => {
    if (e.type === 'message_end' && e.message.role === 'assistant') {
      const usage = (e.message as { usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } } }).usage
      log.info({ model: MODEL, in: usage?.input, out: usage?.output, cacheRead: usage?.cacheRead, cacheWrite: usage?.cacheWrite, cost: usage?.cost?.total, stop: (e.message as { stopReason?: string }).stopReason }, 'core model call')
      const cost = usage?.cost?.total ?? 0
      if (cost > 0) void addCents(userId, cost * 100).catch(() => {})
    }
  })
  return { agent, resetTurns: () => { turns = 0 } }
}

/** Voice: one warm agent per device; each turn is staged so its changes become one card. */
export async function openCoreSession(conn: Conn): Promise<Session> {
  const userId = conn.userId!
  const w = await who(userId)
  const sdk = [...lookupTools(userId), ...workTools(userId), ...screenTools(conn)].filter(t => !REPLACED.has(t.name) && t.name !== 'prepare_cross_app_card')
  const tools = [...coreTools(userId), ...stepTools(userId), ...(await notionCoreTools(userId)), ...fromSdk(sdk)]
  const { agent, resetTurns } = makeAgent(userId, persona(w.name, w.userName, w.tz) + CORE_TALK, tools, `${userId}:${conn.deviceId}:${Date.now()}`, 10)
  let idleSince = Date.now()
  let busy = false
  let lastCard: { id: string; at: number } | null = null
  let contextTokens = 0
  agent.subscribe(e => {
    if (e.type === 'message_end' && e.message.role === 'assistant') {
      const u = (e.message as { usage?: { input?: number; cacheRead?: number; cacheWrite?: number } }).usage
      contextTokens = (u?.input ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0)
    }
  })
  return {
    get idleSince() { return busy ? Date.now() : idleSince },
    async turn(content: string, events: TurnEvents, signal: AbortSignal) {
      busy = true
      resetTurns()
      // the context is append-only (rewriting earlier messages would break the prompt cache); a very long
      // conversation starts over with a short handoff instead of being trimmed in place
      if (contextTokens > 120_000) {
        const recent = agent.state.messages.filter(m => m.role === 'user' || m.role === 'assistant').slice(-6)
        const said = recent.map(m => `${m.role === 'user' ? 'User' : 'You'}: ${((m as { content?: unknown }).content instanceof Array ? ((m as { content: { type: string; text?: string }[] }).content.filter(c => c.type === 'text').map(c => c.text).join(' ')) : String((m as { content?: unknown }).content ?? '')).replace(/<screen>[\s\S]*?<\/screen>|<context>[\s\S]*?<\/context>/g, '').slice(0, 400)}`).join('\n')
        agent.state.messages = agent.state.messages.slice(0, 1)
        content = `(Earlier in this conversation:\n${said}\n)\n${content}`
        contextTokens = 0
        log.info({ userId }, 'core session handed off to a fresh context')
      }
      let textInMsg = false
      const off = agent.subscribe(e => {
        if (e.type === 'message_update' && e.assistantMessageEvent.type === 'text_delta') { textInMsg = true; events.text(e.assistantMessageEvent.delta) }
        else if (e.type === 'tool_execution_start') events.toolStart(toolName(e.toolName))
        else if (e.type === 'message_end' && e.message.role === 'assistant') {
          const calls = ((e.message as { content?: { type: string }[] }).content ?? []).some(c => c.type === 'toolCall')
          if (calls && textInMsg) events.narrationEnded()
          textInMsg = false
        }
      })
      const abort = () => agent.abort()
      signal.addEventListener('abort', abort, { once: true })
      try {
        // the whole turn runs as "asked for by the wearer", and what it prepares is held for one card
        const { staged } = await inConversation(() => stagedTurn(() => agent.prompt(content)))
        // "and also…" right after a card: the new steps join that card instead of making another
        const said = /The user said: "(.*)"\s*$/s.exec(content)?.[1] ?? ''
        const joinTo = /^(and|also|plus|then|oh,? and)\b/i.test(said.trim()) && lastCard && Date.now() - lastCard.at < 5 * 60_000 ? lastCard.id : undefined
        const id = await inConversation(() => flushStaged(staged, joinTo))
        if (id && !String(id).startsWith('staged:')) lastCard = { id: String(id), at: Date.now() }
        const err = agent.state.errorMessage
        if (err) log.warn({ userId, err }, 'core turn error')
        return { ok: !err }
      } catch (err) {
        log.warn({ err: String(err) }, 'core turn failed')
        return { ok: false }
      } finally {
        off()
        signal.removeEventListener('abort', abort)
        busy = false
        idleSince = Date.now()
      }
    },
    close() { agent.abort() },
  }
}

/** Background work (triage, briefs, packs): a fresh agent per job, no lens tools, no staging. */
export async function runCoreJob(userId: string, task: string, maxTurns = 30, effort: 'low' | 'medium' = 'medium') {
  // runJob has already taken a job slot and checked the day's allowance
  const w = await who(userId)
  const t0 = Date.now()
  const brief = await briefing(userId, w.tz)
  const now = new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'short', timeZone: w.tz }).format(new Date())
  // jobs keep the full Wikshi toolbox and the triage procedure their tasks are written for, plus read-anything
  const tools = [...coreTools(userId).filter(t => t.name !== 'google_write'), ...fromSdk([...lookupTools(userId), ...workTools(userId)])]
  const { agent } = makeAgent(userId, persona(w.name, w.userName, w.tz) + WORK, tools, `${userId}:job:${Date.now()}`, maxTurns, effort)
  let result = ''
  agent.subscribe(e => { if (e.type === 'message_end' && e.message.role === 'assistant') result = ((e.message as { content?: { type: string; text?: string }[] }).content ?? []).filter(c => c.type === 'text').map(c => c.text).join('') })
  await agent.prompt(`<context>\n${brief}\n</context>\nNow: ${now}\n\n${task}`).catch(err => log.warn({ err: String(err) }, 'core job failed'))
  const ok = !agent.state.errorMessage
  log.info({ userId, ms: Date.now() - t0, ok, core: 'pi' }, 'agent job')
  return { ok, result }
}
