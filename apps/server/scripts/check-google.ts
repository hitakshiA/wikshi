import { google } from 'googleapis'
import { sql } from '../src/db.ts'
import { googleFor } from '../src/google/oauth.ts'
const [u] = await sql<{ id: string; email: string; isDemo: boolean }[]>`select id, email, is_demo from users order by created_at desc limit 1`
console.log('user', u?.email, 'demo', u?.isDemo)
const auth = await googleFor(u!.id)
const gmail = google.gmail({ version: 'v1', auth })
const prof = await gmail.users.getProfile({ userId: 'me' })
console.log('gmail messagesTotal', prof.data.messagesTotal, 'historyId', !!prof.data.historyId)
const cal = google.calendar({ version: 'v3', auth })
const cl = await cal.calendarList.list({ maxResults: 5 })
console.log('calendars', cl.data.items?.length)
const drive = google.drive({ version: 'v3', auth })
const f = await drive.files.list({ pageSize: 3, fields: 'files(id)' })
console.log('drive files visible', f.data.files?.length)
await sql.end()
