// Seeds the demo account's "Wikshi" Drive folder with the work docs the demo
// world talks about, and records the folder so Wikshi only ever sees it.
import { google } from 'googleapis'
import { sql } from '../src/db.ts'
import { config } from '../src/config.ts'
import { googleFor } from '../src/google/oauth.ts'

const [u] = await sql<{ id: string; settings: { driveRoot?: string } }[]>`select id, settings from users where email = ${config.DEMO_ACCOUNT_EMAIL}`
if (!u) throw new Error('demo user missing')
const drive = google.drive({ version: 'v3', auth: await googleFor(u.id) })

let root = u.settings?.driveRoot
if (!root) {
  const f = await drive.files.create({ requestBody: { name: 'Wikshi', mimeType: 'application/vnd.google-apps.folder' }, fields: 'id' })
  root = f.data.id!
  await sql`update users set settings = jsonb_set(settings, '{driveRoot}', to_jsonb(${root}::text)) where id = ${u.id}`
}

const docs: { name: string; body: string }[] = [
  { name: 'Acme pricing deck v3', body: `Acme rollout: pricing proposal (v3, updated for Harbor Ventures partner meeting)

1. Seats and tiers
- Team: up to 25 seats, $24 per seat per month
- Growth: 26-100 seats, $19 per seat per month
- Enterprise: 100+ seats, custom

2. Volume discount
- 18% off list at 50 seats and above, annual prepay
- Open question: does 18% hold at 40 seats? Finance to confirm by Wednesday

3. Rollout timeline
- Week 1: pilot with 10 seats (Raj's team)
- Week 3: expand to 40 seats
- Week 6: review and annual contract

4. What changed since v2
- Growth tier price down from $21 to $19
- Added annual prepay option` },
  { name: 'Q4 board prep notes', body: `Q4 board prep (Mon 4 pm)

Agenda
- Revenue vs plan: 92% of target, Acme rollout closes the gap
- Hiring: 2 engineers, 1 designer
- Runway: 19 months at current burn

Asks for the board
- Intro to two enterprise buyers
- Feedback on pricing tiers (see Acme pricing deck v3)` },
  { name: 'Landing page hero options', body: `Landing page hero: options from Ana

Option A: "Your chief of staff, in your line of sight." Product shot of the glasses with a card.
Option B: "One glance. One tap. Done." Animated card queue.

Ana's note: A tested better with founders, B with sales teams. Needs a pick by Friday.` },
]
for (const d of docs) {
  const exists = await drive.files.list({ q: `name = '${d.name}' and '${root}' in parents and trashed = false`, fields: 'files(id)' })
  if (exists.data.files?.length) { console.log('exists:', d.name); continue }
  await drive.files.create({
    requestBody: { name: d.name, mimeType: 'application/vnd.google-apps.document', parents: [root] },
    media: { mimeType: 'text/plain', body: d.body },
    fields: 'id',
  })
  console.log('created:', d.name)
}
console.log('folder', root)
await sql.end()
