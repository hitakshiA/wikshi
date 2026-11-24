// Seeds the calendar part of the demo world with REAL events and invites.
// Usage: pnpm tsx --env-file=../../.env scripts/seed-calendar.ts
import { google } from 'googleapis'
import { Resend } from 'resend'
import { sql } from '../src/db.ts'
import { googleFor } from '../src/google/oauth.ts'
import { config } from '../src/config.ts'

const DEMO = config.DEMO_ACCOUNT_EMAIL.toLowerCase()
const COFOUNDER = 'hitakshia089@gmail.com'
const TZ = 'Asia/Kolkata'

async function userId(email: string) {
  const [u] = await sql<{ id: string }[]>`select id from users where email = ${email}`
  if (!u) throw new Error(`${email} is not connected; open /connect/google?hint=${email}`)
  return u.id
}
const cal = async (email: string) => google.calendar({ version: 'v3', auth: await googleFor(await userId(email)) })

/** Local wall-clock time in TZ → ISO string. */
function at(daysFromToday: number, hh: number, mm = 0) {
  const now = new Date()
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(now.getTime() + daysFromToday * 864e5))
  return new Date(`${ymd}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+05:30`).toISOString()
}

async function main() {
  const demo = await cal(DEMO)
  const co = await cal(COFOUNDER)

  // 1. the wearer's own focus block tomorrow 15:00–17:00
  await demo.events.insert({ calendarId: 'primary', requestBody: {
    summary: 'Focus block', start: { dateTime: at(1, 15) }, end: { dateTime: at(1, 17) },
  } })
  // 2. co-founder invite that overlaps it → Wikshi should suggest declining
  await co.events.insert({ calendarId: 'primary', sendUpdates: 'all', requestBody: {
    summary: 'Q4 board prep', start: { dateTime: at(1, 16) }, end: { dateTime: at(1, 16, 30) },
    attendees: [{ email: DEMO }],
  } })
  // 3. co-founder invite with no clash → Wikshi should suggest accepting
  await co.events.insert({ calendarId: 'primary', sendUpdates: 'all', requestBody: {
    summary: 'Design review · landing page', start: { dateTime: at(2, 11) }, end: { dateTime: at(2, 11, 45) },
    attendees: [{ email: DEMO }],
  } })
  // 4. a meeting with Maya starting in ~45 min (Home countdown + "you owe")
  const start = new Date(Math.ceil((Date.now() + 45 * 60e3) / 300e3) * 300e3)
  await demo.events.insert({ calendarId: 'primary', sendUpdates: 'none', requestBody: {
    summary: 'Deck review · Harbor', start: { dateTime: start.toISOString() }, end: { dateTime: new Date(start.getTime() + 30 * 60e3).toISOString() },
    attendees: [{ email: `maya@${config.PERSONA_FROM_DOMAIN}`, displayName: 'Maya Chen' }],
  } })
  // 5. Raj asks to meet (real email through Resend) → scheduling card
  const resend = new Resend(config.RESEND_API_KEY)
  await resend.emails.send({
    from: `Raj Patel · Acme <raj@${config.PERSONA_FROM_DOMAIN}>`,
    to: [DEMO],
    subject: 'Rollout plan walkthrough',
    text: 'Hi,\n\nCan we find 30 minutes next week to walk through the rollout plan with my team? I\'m in New York, so mornings my time work best.\n\nThanks,\nRaj\nHead of Ops, Acme · New York',
  })
  console.log('seeded: focus block, 2 invites, Maya meeting at', start.toISOString(), ', Raj scheduling email')
  await sql.end()
}
main().catch(async e => { console.error(e); await sql.end(); process.exit(1) })
