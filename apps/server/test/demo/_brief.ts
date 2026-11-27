import { sql } from '../../src/db.ts'
import { runJob } from '../../src/agent/wikshi.ts'
import { briefTask, briefDoc } from '../../src/agent/briefs.ts'
const [u] = await sql<{ id: string; tz: string }[]>`select id, tz from users where email like 'thatspace%'`
const [e] = await sql<any[]>`select id, gcal_event_id, title, start_at, attendees from events where user_id = ${u!.id} and title = 'Board call' and start_at > now() order by start_at limit 1`
const m = { id: e.id, gcalEventId: e.gcalEventId, title: e.title, startAt: e.startAt, attendees: (e.attendees as any[]).filter(a => !a.self) }
const doc = await briefDoc(u!.id, m)
console.log('DOC>', doc)
await runJob(u!.id, briefTask(m, u!.tz, doc), 20)
const [c] = await sql<any[]>`select id, payload from cards where user_id = ${u!.id} and dedupe_key = ${'brief:' + e.gcalEventId}`
console.log(JSON.stringify({ title: c?.payload.title, draft: c?.payload.draft, pages: c?.payload.pages, claims: c?.payload.claims }, null, 1))
if (process.argv[2] === 'drop' && c) await sql`delete from cards where id = ${c.id}`
process.exit(0)
