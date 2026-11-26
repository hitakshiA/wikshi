// Re-run Wikshi's preparation on today's demo threads (after a code change), from a clean slate.
import { sql } from '../../src/db.ts'
const SUBJ = '^(re: )?(Before the board call|Launch deck for the retail pitch|Venue headcount|Press embargo|Packaging renders|Northwind: signed contract|Interview request|Caterer|This week in product launches|Retail Pulse: holiday shelf space|Founder Notes #212|Design Digest: packaging that sells|Your receipt for November|Your trip receipt|Events near you this week|Market Brief: Monday|New episodes for you|Hiring Weekly digest|Your order has shipped)$'
const [u] = await sql<{ id: string }[]>`select id from users where email = ${process.env.DEMO_EMAIL!.toLowerCase()}`
const t = await sql`update threads set analyzed_at = null, status = null where user_id = ${u!.id} and subject ~* ${SUBJ} returning gmail_thread_id`
await sql`update cards set status = 'expired' where user_id = ${u!.id} and status in ('ready','shown','snoozed') and type <> 'conflict'`
await sql`update commitments set status = 'open' where user_id = ${u!.id} and person_email = 'jay@wikshi.xyz'`
console.log('threads to prepare again', t.length)
process.exit(0)
