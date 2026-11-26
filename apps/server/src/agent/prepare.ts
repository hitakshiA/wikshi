import type { Card, PlanStep } from '@wikshi/shared'
import { memoryBlock } from './memory.ts'
import { sql } from '../db.ts'
import { structured } from './llm.ts'
import { lastMessageMeta, sentTo } from '../google/gmail.ts'
import { fmtSlot, zonedTime } from '../google/calendar.ts'
import { analyzeThread } from './analyze.ts'
import { upsertCard } from '../cards.ts'
import { log } from '../log.ts'
import { prepareScheduleCard } from './calendarCards.ts'
import { styleNotes } from './learn.ts'
import { z } from 'zod'
import { getSettings } from '../settings.ts'
import { checkAndRevise, RUBRIC_TEXT } from './draftCheck.ts'
import { lookupFacts, sourcesLine } from './grounding.ts'

const SYSTEM = `You write email replies on behalf of the user, in their voice, for Wikshi (an AI chief of staff on smart glasses).
The user will read your draft on a tiny display and approve it with one tap, so:
- Answer exactly what was asked. Be direct and warm. Usually 1–3 sentences, ≤ 60 words.
- Match the user's style from their past messages in the thread (greeting, sign-off, formality). No signature block.
- Never invent facts, dates, numbers, links or attachments the thread doesn't support. If you'd need information you don't have, write the best safe reply (e.g. confirm and say when they'll get it) and lower confidence.
- Never make a decision for the user. If the sender asks the user to choose (A or B, yes or no, which date, which option) and the user hasn't already chosen in the thread, the main draft is a short holding reply ("Thanks, I'll confirm by <when>") and each option goes in its own alternative, labelled by the option (e.g. '300gsm', 'option B', 'no'), with confidence ≤ 0.6. Only when the user's own message in the thread already chose may the main draft state that choice.
- Keep the meaning straight: who is waiting on whom, who owes what. Re-read the thread before writing; a reply that reverses who is late or who decides is worse than no reply.
- Never assert a fact the thread doesn't establish. If the answer depends on something not yet settled (a number, an approval, a confirmation the user said they're still getting), the main draft must be a holding reply that says when they'll hear back (label nothing; it's the default), and each definite answer goes in an alternative labelled by its answer (e.g. 'yes, holds', 'no'). One tap must never send an unverified claim.
- Otherwise alternatives: exactly 2, labelled 'shorter' and 'warmer' (or 'decline' when declining is plausible).
- personLabel: "First Last · Company" in normal capitals (e.g. "Maya Chen · Harbor Ventures"), ≤ 34 chars. Add the company only when the thread or signature names it; never guess it from an email domain.
- privacyLine: "<First name> is waiting · reply", ≤ 34 chars.
- topLine: what this card is about from the user's side, in plain words, ≤ 60 chars, as a person would say it: their question in their words ("Can you confirm A5 or DL for the menu?"), or for a promise "You promised the Fernly deck by 4 pm", or for a nudge "Waiting on Maya's invite for Wednesday". Never instructions to a writer. Write days and months in full ("Friday", "October"), no abbreviations a stranger would have to decode.
- confidence 0..1: how sure you are this reply is right to send as-is.
- When past emails from the user to this person are given, write like those (greeting, length, sign-off, how they say yes and no). They are the best guide to the user's voice.
- Dates: work out every day the sender names from "Now" in the input and use the same day they named. Never shift a day or time.
- commits: list every time, date, amount or promise the main draft makes (accepting a proposed time counts), each time with its exact ISO date-time, so it can be checked against the calendar before the user taps send.
Every text (main and alternatives) must pass these checks; it will be checked against them before the user sees it:
${RUBRIC_TEXT}`

const Draft = z.object({
  draft: z.string(),
  alternatives: z.array(z.object({ label: z.string(), text: z.string() })).describe('2 (or one per remaining option for a choice question, max 3)'),
  confidence: z.number().describe('0..1'),
  personLabel: z.string(),
  privacyLine: z.string(),
  topLine: z.string(),
  usedFiles: z.array(z.string()).describe("names of the user's files (from the files block) whose facts the main draft actually uses; [] if none"),
  commits: z.array(z.object({
    what: z.string().describe('what the main draft commits the user to, ≤ 24 chars, e.g. "accepts Wed 15:00", "deck by Fri", "agrees to $4k"'),
    date: z.string().describe('YYYY-MM-DD of a meeting time it accepts or offers, worked out from "Now"; \'\' otherwise'),
    time: z.string().describe('that clock time, 24h HH:MM exactly as written; \'\' if no specific time'),
  })).describe('every time, date, amount or promise the MAIN draft states; [] if none'),
})

/** Fixed pipeline (fallback when the Wikshi agent can't handle a thread): triage, then the right card. */
export async function processThread(threadRowId: string) {
  const a = await analyzeThread(threadRowId)
  if (!a) return
  const dedupeOf = async () => (await sql<{ g: string; userId: string }[]>`select gmail_thread_id as g, user_id from threads where id = ${threadRowId}`)[0]
  if (a.status === 'TO_REPLY' && a.intent === 'schedule') return prepareScheduleCard(threadRowId, a.ask || a.summary, a.text)
  if (a.status !== 'TO_REPLY' || a.intent !== 'reply') {
    const t = await dedupeOf()
    if (t) await retireThreadCards(t.userId, t.g) // resolved elsewhere
    return
  }
  await prepareReplyCard(threadRowId, a)
}

export async function retireThreadCards(userId: string, gmailThreadId: string) {
  await sql`update cards set status = 'expired' where user_id = ${userId} and dedupe_key = ${`thread:${gmailThreadId}`} and status in ('ready','shown')`
}

/** Writes the reply (Sonnet, in the user's voice) and queues the card. */
export async function prepareReplyCard(
  threadRowId: string,
  a: { ask: string; summary: string; urgency: number; blocking: boolean; text: string },
  attach?: { id: string; name: string; link: string },
  type: 'reply' | 'nudge' | 'owe' = 'reply',
) {
  const [t] = await sql<{ userId: string; gmailThreadId: string; subject: string | null; lastAt: Date | null; email: string; name: string | null }[]>`
    select t.user_id, t.gmail_thread_id, t.subject, t.last_at, u.email, u.name from threads t join users u on u.id = t.user_id where t.id = ${threadRowId}`
  if (!t) return
  const dedupe = `thread:${t.gmailThreadId}`
  const meta = await lastMessageMeta(t.userId, t.gmailThreadId)
  if (!meta) return false
  const me = t.email.toLowerCase()
  // normally answer whoever wrote last; when the user wrote last (a promised
  // follow-up), write again to the people they wrote to
  const lastIsMine = meta.from.every(x => x.email === me)
  const to = (lastIsMine ? meta.to : meta.from).map(x => x.email).filter(e => e !== me)
  // machine senders (doc comment notifications, calendar, no-reply): never answer by email; doc comments get their own card
  if (!to.length || to.every(e => /^(no-?reply|do-?not-?reply|notifications?|mailer-daemon|calendar-notification|comments-noreply|drive-shares-[a-z-]+)([+@.-]|$)|@docs\.google\.com$/i.test(e))) {
    await retireThreadCards(t.userId, t.gmailThreadId)
    log.info({ thread: threadRowId }, 'no reply card: machine sender')
    return false
  }
  const cc = [...(lastIsMine ? [] : meta.to), ...meta.cc].map(x => x.email).filter(e => e !== me && !to.includes(e))
  if (!to.length) return false

  const style = await styleNotes(t.userId, to)
  const st = await getSettings(t.userId)
  const prefs = [
    st.replyTone !== 'match' ? `Tone: ${st.replyTone === 'brief' ? 'brief and direct' : st.replyTone}.` : '',
    st.signOff ? `Sign off as "${st.signOff}" (never any other name).` : '',
    st.replyLanguage ? `Write in ${st.replyLanguage}.` : '',
  ].filter(Boolean).join(' ')
  const [tzRow] = await sql<{ tz: string }[]>`select tz from users where id = ${t.userId}`
  const tz = tzRow?.tz ?? 'UTC'
  // the user's week, so a draft never offers or accepts a time they're already busy
  const busy = await sql<{ title: string | null; startAt: Date; endAt: Date }[]>`
    select title, start_at, end_at from events where user_id = ${t.userId} and status is distinct from 'cancelled' and coalesce(my_response, 'accepted') <> 'declined'
      and start_at > now() and start_at < now() + interval '8 days' order by start_at limit 30`
  const busyLine = busy.map(e => `${fmtSlot(e.startAt, tz)}–${e.endAt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz })} ${e.title ?? 'busy'}`).join('; ')
  // the user's real voice with this person: their last few emails to them
  const past = await sentTo(t.userId, to[0]!, 3).catch(() => [] as string[])
  // answers from the user's own files: when they ask for figures or status the thread doesn't hold
  const facts = type === 'reply' ? await lookupFacts(t.userId, a.ask || a.summary, a.text).catch(() => null) : null
  // the sheet behind the figures is offered as a version (a swipe away), never shared by default:
  // a founder decides whether an investor sees the raw sheet
  const share = !attach && facts?.share ? facts.share : null
  const filesBlock = facts ? `The user's own files that answer this (use them for every figure, date and status; never invent one; if they don't answer something, say the user will confirm):\n${facts.text}\n` : ''
  const kept = await memoryBlock(t.userId).catch(() => '')
  const input = `${filesBlock}${kept ? `${kept}\n` : ''}The user is ${t.name ?? ''} <${t.email}>; this reply goes TO ${to.join(', ')} (greet them, never the user). Now: ${nowLine(tz)} (the user's time zone is ${tz}).\n${busyLine ? `The user is busy (never accept or offer these times): ${busyLine}\n` : ''}${prefs ? `The user's settings: ${prefs}\n` : ''}${style ? `How the user writes (learned from their own edits; follow it):\n${style}\n` : ''}${past.length ? `The user's own recent emails to ${to[0]} (newest first):\n${past.map((x, i) => `<past_email ${i + 1}>\n${x}\n</past_email>`).join('\n')}\n` : ''}${attach ? `Include this file as a link in the reply (it will be shared with them when sent): "${attach.name}" ${attach.link}\n` : ''}${type === 'nudge' ? 'The user is WAITING on them: they asked for something and got no answer. Write a short, friendly nudge from the user asking where it stands. The user owes nothing here. ' : lastIsMine ? 'The user wrote last and owes a follow-up. ' : ''}What they need to answer: ${a.ask || a.summary}\n\n<thread>\n${a.text}\n</thread>`
  const first = await structured({ userId: t.userId, effort: 'medium', system: SYSTEM, input, schema: Draft, maxTokens: 6000 })
  first.alternatives = first.alternatives.slice(0, 3)
  // a second look before it reaches the lens: rules checked in code and by a fast checker, one fix if any fail
  const firstCommits = await draftCommits(t.userId, first.draft, tz).catch(() => first.commits ?? [])
  const pastTimes = firstCommits.flatMap(c => {
    const at = c.date && c.time && /^\d{4}-\d{2}-\d{2}$/.test(c.date) && /^\d{1,2}:\d{2}$/.test(c.time) ? zonedTime(c.date, c.time, tz) : null
    return at && !Number.isNaN(at.getTime()) && at.getTime() < Date.now() - 60e3 ? [dayWords(at, tz)] : []
  })
  const { draft: d, fixed } = await checkAndRevise({
    userId: t.userId, system: SYSTEM, input, draft: first, schema: Draft, pastTimes,
    toFirst: firstName(first.personLabel, to[0]!), userFirst: (t.name ?? '').trim().split(/\s+/)[0] ?? '',
  })
  d.alternatives = d.alternatives.slice(0, 3)

  // where the figures came from: only the files the reply really used
  // the shared sheet already shows on the card ("+ Finance plan"): name only the other sources
  const used = facts ? sourcesLine(facts, d.usedFiles) : ''
  // share the file first, so the link in the email already works when it lands
  const plan: PlanStep[] = [...(attach ? to.map((email): PlanStep => ({ kind: 'drive.grant', fileId: attach.id, email, role: st.shareRole })) : []), {
    kind: 'gmail.send', threadId: t.gmailThreadId, to, cc, subject: meta.subject, body: d.draft,
    inReplyTo: meta.messageId || undefined,
  }]
  // what the draft commits you to, read back out of the finished draft by a separate step (the drafter
  // doesn't reliably list its own promises), then checked against your calendar before you can tap send
  const found = fixed.length ? await draftCommits(t.userId, d.draft, tz).catch(() => d.commits ?? []) : firstCommits
  const checked = await checkCommits(t.userId, found.length ? found : d.commits ?? [])
  // they asked for a time the user is already booked: say so on the card, whatever the draft offers
  const asked = await askedClash(t.userId, a.ask || a.summary, a.text, tz).catch(() => '')
  if (asked) { checked.line = [asked, checked.line].filter(Boolean).join(' · '); checked.problem = true }
  const card: Omit<Card, 'id' | 'createdAt'> = {
    type,
    priority: Math.round(100 * (0.5 * a.urgency + (a.blocking ? 0.3 : 0) + 0.2)),
    risk: d.confidence < 0.5 || checked.problem ? 'high' : 'low',
    ...(checked.line || used ? { claims: [used, checked.line].filter(Boolean).join(' · ') } : {}),
    // whose side we're on is decided here, not by the model: a nudge means YOU are waiting
    privacyLine: type === 'nudge' ? `Waiting on ${firstName(d.personLabel, to[0]!)}` : type === 'owe' ? `You owe ${firstName(d.personLabel, to[0]!)}` : d.privacyLine,
    title: cleanLabel(d.personLabel),
    quote: d.topLine || (a.ask ? `"${a.ask}"` : a.summary),
    draft: d.draft,
    readback: `to ${to.join(', ')}${cc.length ? ` · cc ${cc.length}` : ''}${attach ? ` · + ${attach.name}` : ''}`,
    primary: { id: 'send', label: 'send' },
    variants: d.alternatives.map((x, i) => ({ id: `alt${i}:${x.label}`, label: x.label })),
    voiceEditable: true,
    confidence: d.confidence,
    personEmail: to[0],
    sources: [{ kind: 'gmail', id: t.gmailThreadId, title: t.subject ?? '' }, ...(attach ? [{ kind: 'drive' as const, id: attach.id, title: attach.name }] : [])],
  }
  // the sender's mail can be quieted from the card itself: it stops interrupting, and waits lower in the queue
  const quieted = st.quietSenders.map(x => x.toLowerCase()).includes((to[0] ?? '').toLowerCase())
  if (quieted) card.priority = Math.min(card.priority, 25)
  const quiet = { label: 'quiet them', text: `Stop ${to[0]} from interrupting you. Their mail still gets cards, lower in your queue.`, primaryLabel: 'never interrupt', readback: 'undo in Activity',
    plan: [{ kind: 'sender.quiet', email: to[0]! }] as PlanStep[] }
  // always one way out that sends nothing: leave the draft in Gmail to finish at a keyboard
  const toDrafts = { label: 'to drafts', text: d.draft, primaryLabel: 'save draft', readback: 'into your Gmail Drafts · nothing is sent',
    plan: [{ kind: 'gmail.draft', threadId: t.gmailThreadId, to, cc, subject: meta.subject, body: d.draft, inReplyTo: meta.messageId || undefined }] as PlanStep[] }
  if (st.replyDefault === 'draft') {
    // the user's setting: replies land in Drafts by default; sending is the alternative
    const sendNow = { label: 'send now', text: d.draft, primaryLabel: 'send', readback: card.readback, plan }
    card.primary = { id: 'draft', label: 'save draft' }
    card.readback = toDrafts.readback
    card.variants.push({ id: `alt${d.alternatives.length}:send now`, label: 'send now' })
    await upsertCard(t.userId, dedupe, card, toDrafts.plan, { alternatives: [...d.alternatives.map(x => ({ ...x, plan: [{ ...toDrafts.plan[0]!, body: x.text }] as PlanStep[], primaryLabel: 'save draft', readback: toDrafts.readback })), sendNow], at: t.lastAt?.toISOString() })
    log.info({ thread: threadRowId, confidence: d.confidence }, 'reply card prepared (drafts default)')
    return true
  }
  card.variants.push({ id: `alt${d.alternatives.length}:to drafts`, label: 'to drafts' })
  if (!quieted) card.variants.push({ id: `alt${d.alternatives.length + 1}:quiet them`, label: 'quiet them' })
  // the figures' sheet, view-only, as its own version: the same reply with the link, shared as it sends
  const withSheet = share ? (() => {
    const body = `${d.draft.replace(/\s+$/, '')}\n\nThe sheet behind these numbers (view only): ${share.link}`
    return { label: 'with the sheet', text: body, primaryLabel: 'share + send', readback: `${card.readback} · + ${share.name} (view only)`,
      plan: [...to.map((email): PlanStep => ({ kind: 'drive.grant', fileId: share.id, email, role: 'reader' })), { ...(plan.at(-1) as PlanStep & { kind: 'gmail.send' }), body }] as PlanStep[] }
  })() : null
  if (withSheet) card.variants.unshift({ id: 'alt-sheet:with the sheet', label: 'with the sheet' })
  await upsertCard(t.userId, dedupe, card, plan, { alternatives: [...(withSheet ? [withSheet] : []), ...d.alternatives, toDrafts, ...(quieted ? [] : [quiet])], at: t.lastAt?.toISOString() })
  log.info({ thread: threadRowId, confidence: d.confidence }, 'reply card prepared')
  return true
}

/**
 * Checks what a draft commits the user to. Times are checked against their calendar (a clash, the past,
 * the middle of the night); the line reads like "offers Thu 15:00 (free)" or "! Thu 15:00 clashes: design review"
 */
export async function checkCommits(userId: string, commits: { what: string; date?: string; time?: string }[]) {
  if (!commits.length) return { line: '', problem: false }
  const [u] = await sql<{ tz: string }[]>`select tz from users where id = ${userId}`
  const tz = u?.tz ?? 'UTC'
  const bits: string[] = []
  let problem = false
  for (const c of commits.slice(0, 2)) {
    const at = c.date && c.time && /^\d{4}-\d{2}-\d{2}$/.test(c.date) && /^\d{1,2}:\d{2}$/.test(c.time) ? zonedTime(c.date, c.time, tz) : null
    // a promise with no time ("I'll confirm shortly") is already in the draft above it: repeating it is noise
    if (!at || Number.isNaN(at.getTime())) continue
    const hour = Number(at.toLocaleString('en-GB', { hour: '2-digit', hour12: false, timeZone: tz }))
    const [clash] = await sql<{ title: string | null }[]>`
      select title from events where user_id = ${userId} and status is distinct from 'cancelled' and coalesce(my_response, 'accepted') <> 'declined'
        and start_at < ${new Date(at.getTime() + 30 * 60e3)} and end_at > ${at} limit 1`
    const when = dayWords(at, tz)
    // a deadline ("by 4pm") only matters once it's impossible; a meeting time is checked against the calendar
    if (/\b(by|before|until|deadline|due)\b/i.test(c.what)) { if (at.getTime() < Date.now() - 60e3) { problem = true; bits.push(`check: it says by ${when}, already past`) } continue }
    if (at.getTime() < Date.now() - 60e3) { problem = true; bits.push(`check: ${when} already passed`) }
    else if (clash) { problem = true; bits.push(`check: ${when} clashes with ${(clash.title ?? 'a meeting').slice(0, 22)}`) }
    else if (hour < 7 || hour >= 21) { problem = true; bits.push(`check: ${when} is out of hours`) }
    else bits.push(`you're free ${when}`)
  }
  return { line: bits.join(' · '), problem }
}

/** "today 16:00", "tomorrow 09:30", "Wed 15:00": how a person says a time this week. */
function dayWords(at: Date, tz: string) {
  const day = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: tz })
  const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz })
  const today = day(new Date()), tomorrow = day(new Date(Date.now() + 864e5))
  return day(at) === today ? `today ${time}` : day(at) === tomorrow ? `tomorrow ${time}` : fmtSlot(at, tz)
}

/** "Monday 23 November 2026, 15:42" in the user's zone: drafts must never guess what day it is. */
function nowLine(tz: string) {
  return new Intl.DateTimeFormat('en-GB', { dateStyle: 'full', timeStyle: 'short', timeZone: tz }).format(new Date())
}

/** Every time, date, amount or promise a finished draft makes, with exact ISO times. */
export async function draftCommits(userId: string, draft: string, tz: string) {
  const r = await structured({
    userId, model: 'fast',
    system: 'List every commitment an email draft makes: each time it accepts or offers, each deadline, amount or promise. Give date and time ONLY for a specific meeting time (e.g. "Wed 15:00" → date of the coming Wednesday, time 15:00) or a deadline with a clock time ("by 4pm today" → today, 16:00; its what starts with "by"), worked out from "Now". A day with no time ("would Thursday work?") or a question asking them to pick has date and time \'\'. If none, return [].',
    input: `Now: ${nowLine(tz)} (zone ${tz}).\n<draft>\n${draft}\n</draft>`,
    schema: z.object({ commits: Draft.shape.commits }), maxTokens: 800,
  })
  return r.commits
}

/** "Maya Chen · Harbor Ventures": proper case, and no company guessed from a mail domain. */
export function cleanLabel(label: string) {
  const [name, org] = label.split(' · ')
  const cap = (w: string) => w.replace(/\b([a-z])/g, c => c.toUpperCase())
  const junk = /^(gmail|googlemail|outlook|hotmail|yahoo|icloud|proton|wikshi|me|mail)$/i
  return org && !junk.test(org.trim()) ? `${cap(name!.trim())} · ${org.trim().replace(/^[a-z]/, c => c.toUpperCase())}` : cap(name!.trim())
}
const firstName = (label: string, email: string) => (label.split(' · ')[0]!.trim().split(/\s+/)[0] || email.split('@')[0]!).replace(/^[a-z]/, c => c.toUpperCase())

/** "check: they asked for Thu 14:00, you're booked (Supplier call)": a time the sender proposed that clashes. */
export async function askedClash(userId: string, ask: string, thread: string, tz: string) {
  const theirs = `${ask}\n${thread.slice(-1500)}`
  if (!/\b(mon|tue|wed|thu|fri|sat|sun)\w*\b|\btoday\b|\btomorrow\b|\b\d{1,2}(:\d{2})?\s?(am|pm)\b|\b\d{1,2}:\d{2}\b/i.test(ask)) return ''
  const times = await draftCommits(userId, theirs, tz)
  for (const c of times.slice(0, 3)) {
    const at = c.date && c.time && /^\d{4}-\d{2}-\d{2}$/.test(c.date) && /^\d{1,2}:\d{2}$/.test(c.time) ? zonedTime(c.date, c.time, tz) : null
    if (!at || Number.isNaN(at.getTime()) || at.getTime() < Date.now()) continue
    const [clash] = await sql<{ title: string | null }[]>`
      select title from events where user_id = ${userId} and status is distinct from 'cancelled' and coalesce(my_response, 'accepted') <> 'declined'
        and start_at < ${new Date(at.getTime() + 30 * 60e3)} and end_at > ${at} limit 1`
    if (clash) return `check: they asked for ${dayWords(at, tz)}, you're booked (${(clash.title ?? 'a meeting').slice(0, 20)})`
  }
  return ''
}

