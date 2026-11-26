import { sql } from '../../src/db.ts'
const [u] = await sql<{ id: string }[]>`select id from users where email like 'thatspace%'`
const rows = await sql`select subject, status, intent, analyzed_at is not null as analyzed, last_at from threads where user_id = ${u!.id} and last_at > now() - interval '3 hours' order by last_at desc limit 30`
for (const r of rows) console.log(r.analyzed, r.status, r.intent, '|', r.subject)
process.exit(0)
