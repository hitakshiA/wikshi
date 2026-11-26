import { google } from 'googleapis'
import { sql } from '../../src/db.ts'
import { googleFor } from '../../src/google/oauth.ts'
const [u] = await sql<{ id: string }[]>`select id from users where email like 'thatspace%'`
const g = google.gmail({ version: 'v1', auth: await googleFor(u!.id) })
for (const q of ['subject:"Before the board call"', 'subject:"Venue headcount"', 'from:claire@wikshi.xyz', 'subject:"Launch deck for the retail pitch"']) {
  const t = (await g.users.messages.list({ userId: 'me', q: `in:anywhere ${q}`, maxResults: 3 })).data.messages ?? []
  const m = t[0] ? (await g.users.messages.get({ userId: 'me', id: t[0].id!, format: 'minimal' })).data : null
  console.log(q, t.length, m?.labelIds?.join(','))
}
process.exit(0)
