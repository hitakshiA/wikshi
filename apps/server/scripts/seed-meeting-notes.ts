// Demo world: a meeting with Raj that just ended (added without sending invites)
// and its "Notes by Gemini" doc in the Wikshi Drive folder, so the after-meeting
// pack has something real to work from.
import { google } from 'googleapis'
import { sql } from '../src/db.ts'
import { config } from '../src/config.ts'
import { googleFor } from '../src/google/oauth.ts'
import { syncCalendar } from '../src/google/calendar.ts'

const [u] = await sql<{ id: string; settings: { driveRoot?: string } }[]>`select id, settings from users where email = ${config.DEMO_ACCOUNT_EMAIL}`
if (!u?.settings?.driveRoot) throw new Error('run seed-drive first')
const auth = await googleFor(u.id)
const title = 'Rollout sync · Acme'
const end = new Date(Date.now() - 4 * 60e3); end.setSeconds(0, 0)
const start = new Date(end.getTime() - 30 * 60e3)
const cal = google.calendar({ version: 'v3', auth })
const ev = await cal.events.insert({
  calendarId: 'primary', sendUpdates: 'none',
  requestBody: { summary: title, start: { dateTime: start.toISOString() }, end: { dateTime: end.toISOString() }, attendees: [{ email: 'raj@wikshi.xyz', displayName: 'Raj Patel' }] },
})
const drive = google.drive({ version: 'v3', auth })
const day = start.toISOString().slice(0, 10)
const notes = `Notes by Gemini · ${title} · ${day}

Attendees: Akash, Raj Patel (Acme)

Summary
Raj's team is ready to start the pilot next Monday with 10 seats. Procurement still needs the 40-seat discount answer before Wednesday. Raj asked for a one-page rollout plan he can forward to his VP.

Decisions
- Pilot starts Monday with 10 seats on the Growth tier
- Expansion to 40 seats is planned for week 3, pending the discount answer

Action items
- Akash: confirm with finance whether 18% holds at 40 seats, reply to Raj by Tuesday
- Akash: send Raj a one-page rollout plan by Wednesday
- Raj: share the list of 10 pilot users by Friday
- Raj: book the week-3 review with his VP

Next steps
Check in again after the pilot's first week.`
await drive.files.create({
  requestBody: { name: `Notes by Gemini · ${title}`, mimeType: 'application/vnd.google-apps.document', parents: [u.settings.driveRoot] },
  media: { mimeType: 'text/plain', body: notes }, fields: 'id',
})
await syncCalendar(u.id)
console.log('meeting', ev.data.id, start.toISOString(), '→', end.toISOString())
await sql.end()
