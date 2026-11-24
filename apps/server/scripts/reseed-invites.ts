// Re-sends the co-founder's demo invites (deletes and recreates them) after the
// demo calendar starts accepting invitations from everyone.
import { google } from 'googleapis'
import { sql } from '../src/db.ts'
import { googleFor } from '../src/google/oauth.ts'
import { config } from '../src/config.ts'
const [co] = await sql<{ id: string }[]>`select id from users where email = 'hitakshia089@gmail.com'`
const cal = google.calendar({ version: 'v3', auth: await googleFor(co!.id) })
const items = (await cal.events.list({ calendarId: 'primary', timeMin: new Date().toISOString(), maxResults: 50, singleEvents: true })).data.items ?? []
for (const e of items.filter(e => ['Q4 board prep', 'Design review · landing page'].includes(e.summary ?? ''))) {
  await cal.events.delete({ calendarId: 'primary', eventId: e.id!, sendUpdates: 'none' })
  await cal.events.insert({ calendarId: 'primary', sendUpdates: 'all', requestBody: {
    summary: e.summary, start: e.start, end: e.end, attendees: [{ email: config.DEMO_ACCOUNT_EMAIL }],
  } })
  console.log('re-invited:', e.summary)
}
await sql.end()
