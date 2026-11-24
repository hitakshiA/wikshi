// Creates the wikshi Notion databases (if needed) and runs one promise sync for a user.
import { sql } from '../src/db.ts'
import { config } from '../src/config.ts'
import { ensureNotion, syncPromises, searchNotion } from '../src/notion/notion.ts'
const email = process.argv[2] ?? config.DEMO_ACCOUNT_EMAIL
const [u] = await sql<{ id: string }[]>`select id from users where email = ${email}`
if (!u) throw new Error('no such user')
const ctx = await ensureNotion(u.id)
console.log('notion', ctx && { root: ctx.root, tasks: ctx.tasks, promises: ctx.promises })
await syncPromises(u.id)
const [c] = await sql`select count(*)::int n, count(notion_page_id)::int synced from commitments where user_id = ${u.id} and status = 'open'`
console.log('open promises', c)
console.log((await searchNotion(u.id, 'pricing')).slice(0, 400))
await sql.end()
