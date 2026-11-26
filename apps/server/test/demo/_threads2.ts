import { sql } from '../../src/db.ts'
const [u] = await sql<{ id: string }[]>`select id from users where email like 'thatspace%'`
const rows = await sql`select subject, status, intent, analyzed_at, last_at from threads where user_id = ${u!.id} and subject = any(${['Before the board call', 'Venue headcount', 'Press embargo', 'Packaging renders', 'Launch deck for the retail pitch', 'This week in product launches']})`
for (const r of rows) console.log(r.subject, '|', r.status, r.intent, r.analyzed_at, r.last_at)
process.exit(0)
