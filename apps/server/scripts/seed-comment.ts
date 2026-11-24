// Demo world: the co-founder (Hitakshi) comments on "Q4 board prep notes" and
// mentions the demo user, so Wikshi has a Drive comment to handle (plan C10).
import { google } from 'googleapis'
import { sql } from '../src/db.ts'
import { config } from '../src/config.ts'
import { googleFor } from '../src/google/oauth.ts'
const COFOUNDER = 'hitakshia089@gmail.com'
const [demo] = await sql<{ id: string; settings: { driveRoot?: string } }[]>`select id, settings from users where email = ${config.DEMO_ACCOUNT_EMAIL}`
const [cof] = await sql<{ id: string }[]>`select id from users where email = ${COFOUNDER}`
if (!demo?.settings?.driveRoot || !cof) throw new Error('needs the demo Drive folder and the co-founder connected')
const dd = google.drive({ version: 'v3', auth: await googleFor(demo.id) })
const f = (await dd.files.list({ q: `name = 'Q4 board prep notes' and '${demo.settings.driveRoot}' in parents and trashed = false`, fields: 'files(id)' })).data.files?.[0]
if (!f?.id) throw new Error('run seed-drive first')
await dd.permissions.create({ fileId: f.id, sendNotificationEmail: false, requestBody: { type: 'user', role: 'writer', emailAddress: COFOUNDER } })
const cd = google.drive({ version: 'v3', auth: await googleFor(cof.id) })
const c = await cd.comments.create({ fileId: f.id, fields: 'id', requestBody: {
  content: `Akash, can you fix the Q3 revenue number before Monday's board prep? It should be 94%, not 92%. +${config.DEMO_ACCOUNT_EMAIL}`,
  quotedFileContent: { mimeType: 'text/plain', value: 'Revenue vs plan: 92% of target' },
} })
console.log('comment', c.data.id, 'on', f.id)
await sql.end()
