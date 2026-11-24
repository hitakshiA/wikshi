// Rebuilds invite cards for every connected (non-seed) user right now.
import { sql } from '../src/db.ts'
import { prepareInviteCards } from '../src/agent/calendarCards.ts'
for (const u of await sql<{ id: string }[]>`select id from users where coalesce((settings->>'seedOnly')::boolean,false) = false`) await prepareInviteCards(u.id)
await sql.end()
