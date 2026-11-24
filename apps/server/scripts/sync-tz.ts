import { google } from 'googleapis'
import { sql } from '../src/db.ts'
import { googleFor } from '../src/google/oauth.ts'
// One-off: refresh every connected user's time zone from Google Calendar.
for (const u of await sql<{ id: string; email: string }[]>`select distinct u.id, u.email from users u join accounts a on a.user_id = u.id where a.provider = 'google'`) {
  const cal = google.calendar({ version: 'v3', auth: await googleFor(u.id) })
  const tz = (await cal.settings.get({ setting: 'timezone' })).data.value
  if (tz) await sql`update users set tz = ${tz} where id = ${u.id}`
  console.log(u.email, tz)
}
await sql.end()
