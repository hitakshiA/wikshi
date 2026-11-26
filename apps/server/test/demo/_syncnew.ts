// Skip the archive backlog: move Gmail's sync cursor to now, then pull in only today's demo mail.
import { google } from 'googleapis'
import { sql } from '../../src/db.ts'
import { googleFor } from '../../src/google/oauth.ts'
import { syncThread } from '../../src/google/gmail.ts'
const [u] = await sql<{ id: string }[]>`select id from users where email = ${process.env.DEMO_EMAIL!.toLowerCase()}`
const auth = await googleFor(u!.id)
const g = google.gmail({ version: 'v1', auth })
const prof = await g.users.getProfile({ userId: 'me' })
await sql`update sync_state set cursor = ${prof.data.historyId ?? null}, updated_at = now() where user_id = ${u!.id} and source = 'gmail'`
const ids = (await g.users.threads.list({ userId: 'me', q: 'newer_than:1d (from:wikshi.xyz OR to:wikshi.xyz)', maxResults: 50 })).data.threads?.map(t => t.id!) ?? []
let n = 0
for (const id of ids) { if (await syncThread(u!.id, g, id, false).catch(e => { console.log('skip', String(e).slice(0, 80)); return null })) n++ }
console.log('cursor moved; synced', n, 'of', ids.length)
process.exit(0)
