import { google } from 'googleapis'
import { sql } from '../../src/db.ts'
import { googleFor } from '../../src/google/oauth.ts'
const [u] = await sql<{ id: string }[]>`select id from users where email like 'thatspace%'`
const g = google.gmail({ version: 'v1', auth: await googleFor(u!.id) })
const l = (await g.users.labels.get({ userId: 'me', id: 'INBOX' })).data
console.log('INBOX messages', l.messagesTotal, 'threads', l.threadsTotal)
process.exit(0)
