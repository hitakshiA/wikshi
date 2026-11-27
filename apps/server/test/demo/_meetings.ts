import { sql } from '../../src/db.ts'
const [u] = await sql<{ id: string }[]>`select id from users where email like 'thatspace%'`
const to = process.argv[2] === 'restore' ? 'confirmed' : 'cancelled'
const from = to === 'confirmed' ? 'cancelled' : 'confirmed'
const r = await sql`update events set status = ${to} where user_id = ${u!.id} and title in ('Launch review','Board call','Supplier call') and status is not distinct from ${from} and end_at > now()`
console.log(to, r.count)
process.exit(0)
