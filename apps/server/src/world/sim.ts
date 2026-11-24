import { Resend } from 'resend'
import { google } from 'googleapis'
import { z } from 'zod'
import { config } from '../config.ts'
import { sql } from '../db.ts'
import { structured } from '../agent/llm.ts'
import { googleFor } from '../google/oauth.ts'
import { threadText } from '../google/gmail.ts'
import { connectionsOf } from '../ws/hub.ts'
import { log } from '../log.ts'

// The demo world (plan §10.4). The outside contacts are real mailboxes on
// wikshi.xyz, sending real email through Resend:
// - reactions: when Wikshi sends one of them something, they answer in
//   character a minute or two later, in the same thread;
// - beats: while a demo device is connected, the storyline moves on every few
//   minutes with a new email, so a judge sees mail arriving and Wikshi reacting.
// Only the demo account takes part; personas only ever write to it.

export interface Persona { email: string; name: string; org: string; role: string; city: string; tz: string; voice: string; context: string }

export const PERSONAS: Persona[] = [
  {
    email: `maya@${config.PERSONA_FROM_DOMAIN}`, name: 'Maya Chen', org: 'Harbor Ventures', role: 'Partner', city: 'London', tz: 'Europe/London',
    voice: 'Warm, brisk, investor. Short paragraphs, signs off "M".',
    context: 'Leads the user\'s seed round discussions. Presenting the company to her partners on Thursday and needs the updated pricing deck first. Cares about pricing discipline and the Acme rollout as proof.',
  },
  {
    email: `raj@${config.PERSONA_FROM_DOMAIN}`, name: 'Raj Patel', org: 'Acme', role: 'Head of Ops', city: 'New York', tz: 'America/New_York',
    voice: 'Practical, polite, a bit pressed for time. Signs off "Raj".',
    context: 'Customer rolling the user\'s product out at Acme: pilot of 10 seats Monday, 40 seats in week 3. Procurement needs to know by Wednesday if the 18% discount holds at 40 seats. Wants a one-page rollout plan for his VP.',
  },
  {
    email: `ana@${config.PERSONA_FROM_DOMAIN}`, name: 'Ana Silva', org: 'Lumen Studio', role: 'Designer', city: 'Lisbon', tz: 'Europe/Lisbon',
    voice: 'Friendly, visual, concise; uses "x" as a sign-off.',
    context: 'Designing the user\'s landing page. Has hero options A and B; A tested better with founders, B with sales teams. Needs a pick by Friday to ship.',
  },
]
const byEmail = (e: string) => PERSONAS.find(p => p.email === e.toLowerCase())

const resend = () => new Resend(config.RESEND_API_KEY)

async function isDemo(userId: string) {
  const [u] = await sql<{ email: string; isDemo: boolean }[]>`select email, is_demo from users where id = ${userId}`
  return !!u && (u.isDemo || u.email.toLowerCase() === config.DEMO_ACCOUNT_EMAIL.toLowerCase()) ? u.email : null
}

// ---- reactions ----------------------------------------------------------------------------
const Reply = z.object({ body: z.string(), more: z.boolean().describe('true if this reply asks the user for something new') })

/**
 * Called after Wikshi sent a verified email. Every persona on it answers once,
 * in the same thread, after a human-ish pause.
 */
export async function onSent(userId: string, gmailMessageId: string, step: { to: string[]; cc?: string[]; subject: string }) {
  const me = await isDemo(userId)
  if (!me || !config.RESEND_API_KEY) return
  const people = [...step.to, ...(step.cc ?? [])].map(byEmail).filter((p): p is Persona => !!p)
  if (!people.length) return
  const gmail = google.gmail({ version: 'v1', auth: await googleFor(userId) })
  const msg = await gmail.users.messages.get({ userId: 'me', id: gmailMessageId, format: 'metadata', metadataHeaders: ['Message-ID', 'References'] })
  const header = (n: string) => msg.data.payload?.headers?.find(h => h.name?.toLowerCase() === n.toLowerCase())?.value ?? ''
  const messageId = header('Message-ID')
  const references = [header('References'), messageId].filter(Boolean).join(' ')
  const threadId = msg.data.threadId!
  for (const p of people) {
    const delay = 60_000 + Math.random() * 60_000
    setTimeout(() => void reply(userId, me, p, threadId, step.subject, messageId, references).catch(err => log.warn({ err, persona: p.email }, 'persona reply failed')), delay)
    log.info({ persona: p.email, inSec: Math.round(delay / 1000) }, 'persona will reply')
  }
}

async function reply(userId: string, me: string, p: Persona, threadId: string, subject: string, inReplyTo: string, references: string) {
  const text = await threadText(userId, threadId, 6000)
  const r = await structured({
    userId, model: 'fast', effort: 'low', maxTokens: 1500,
    system: `You are ${p.name}, ${p.role} at ${p.org} in ${p.city}. ${p.context}
Style: ${p.voice}
Write your next email in this thread, replying to the latest message from the other person. Stay consistent with everything already said. Be realistic: acknowledge what they sent, react to it, and if something is still open for you, say so or ask one clear follow-up. 30 to 90 words. Plain text, no subject line.`,
    input: `<thread>\n${text}\n</thread>`,
    schema: Reply,
  })
  await resend().emails.send({
    from: `${p.name} · ${p.org} <${p.email}>`,
    to: [me],
    subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`,
    text: r.body,
    headers: { 'In-Reply-To': inReplyTo, References: references },
  })
  log.info({ persona: p.email, subject }, 'persona replied')
}

// ---- beats ---------------------------------------------------------------------------------
interface Beat { id: string; from: Pick<Persona, 'name' | 'org' | 'email'>; subject: string; body: string }
const NEWS = { name: 'Harbor Weekly', org: 'Harbor Ventures', email: `news@${config.PERSONA_FROM_DOMAIN}` }
const BILLING = { name: 'Lumen Studio', org: 'Billing', email: `billing@${config.PERSONA_FROM_DOMAIN}` }
const [MAYA, RAJ, ANA] = PERSONAS as [Persona, Persona, Persona]
const BEATS: Beat[] = [
  { id: 'raj-contract', from: RAJ, subject: 'Signed order form', body: 'Hi,\n\nLegal is reviewing the order form now. I\'ll send the signed copy by Tuesday so we can start the pilot on time.\n\nRaj' },
  { id: 'ana-copy', from: ANA, subject: 'Hero copy: one line to approve', body: 'Hi!\n\nFor whichever hero you pick, can you approve this subline: "Every decision, ready for one tap." Yes or no is enough.\n\nx Ana' },
  { id: 'maya-intro', from: MAYA, subject: 'Intro: Lena at Northwind', body: 'Hi,\n\nLena runs ops at Northwind and is looking at tools like yours. Happy to intro if you can do a 20-minute call next week. Want me to connect you?\n\nM' },
  { id: 'fyi-news', from: NEWS, subject: 'Harbor Weekly: 5 things founders asked us this week', body: 'This week: pricing pages that convert, how to run a pilot, hiring your first ops lead, board decks that land, and our portfolio jobs board.\n\nYou are receiving this because you subscribed to Harbor Weekly. Unsubscribe any time.' },
  { id: 'fyi-receipt', from: BILLING, subject: 'Receipt: Lumen Studio invoice #2041 paid', body: 'Thanks! We received your payment of $1,800.00 for invoice #2041 (landing page design, milestone 2).\n\nNo action needed.' },
  { id: 'raj-users', from: RAJ, subject: 'Pilot users', body: 'Hi,\n\nHere are our 10 pilot users: the ops leads in NY and Austin plus my team. Can you set up their accounts by Friday?\n\nRaj' },
]

const BEAT_EVERY_MS = 4 * 60_000
let lastBeatAt = 0

/** While someone is wearing the demo glasses, play the next storyline beat every few minutes. */
export async function playBeats(userId: string) {
  const me = await isDemo(userId)
  if (!me || !config.RESEND_API_KEY || process.env.WORLD_BEATS === 'off') return
  if (!connectionsOf(userId).some(c => c.ws.readyState === c.ws.OPEN)) return
  if (Date.now() - lastBeatAt < BEAT_EVERY_MS) return
  const played = new Set((await sql<{ beat: string }[]>`select beat from world_beats where user_id = ${userId}`).map(r => r.beat))
  const next = BEATS.find(b => !played.has(b.id))
  if (!next) return
  lastBeatAt = Date.now()
  await resend().emails.send({ from: `${next.from.name} · ${next.from.org} <${next.from.email}>`, to: [me], subject: next.subject, text: next.body })
  await sql`insert into world_beats (user_id, beat) values (${userId}, ${next.id}) on conflict do nothing`
  log.info({ beat: next.id }, 'world beat played')
}

/** Starts the storyline over (judge sessions, demo takes). */
export async function resetBeats(userId: string) {
  await sql`delete from world_beats where user_id = ${userId}`
  lastBeatAt = 0
}
