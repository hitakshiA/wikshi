import { sql } from '../../src/db.ts'
const [u] = await sql<{ id: string }[]>`select id from users where email = ${process.env.E2E_EMAIL!}`
const id = u!.id
// test leftovers on the shared demo account: E2E cards, reminders and duplicate promises
const c = await sql`update cards set status = 'expired' where user_id = ${id} and status in ('ready','shown','snoozed','held') and (payload::text ilike '%E2E%' or dedupe_key ilike '%e2e%')`
const r = await sql`update reminders set status = 'cancelled' where user_id = ${id} and status in ('open','shown') and (text ilike '%E2E%' or text ~* '\m[0-9a-f]{6}\M')`
const d = await sql`update commitments c set status = 'done', updated_at = now() where c.user_id = ${id} and c.status = 'open' and exists (
  select 1 from commitments o where o.user_id = c.user_id and o.status = 'open' and o.owner = c.owner and lower(coalesce(o.person_email,'')) = lower(coalesce(c.person_email,'')) and lower(o.what) = lower(c.what) and o.created_at < c.created_at)`
console.log({ cards: c.count, reminders: r.count, dupPromises: d.count })
process.exit(0)
