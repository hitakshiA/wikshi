// Let the full assistant handle one demo thread (it can write to third people, not just reply).
import { sql } from '../../src/db.ts'
import { runJob } from '../../src/agent/wikshi.ts'
const [t] = await sql<{ id: string; userId: string; gmailThreadId: string; subject: string }[]>`select t.id, t.user_id, t.gmail_thread_id, t.subject from threads t join users u on u.id = t.user_id where u.email = ${process.env.DEMO_EMAIL!.toLowerCase()} and t.subject = ${process.argv[2]!}`
const r = await runJob(t!.userId, `New or updated email threads to handle (today is ${new Date().toISOString().slice(0, 10)}):\n- thread=${t!.gmailThreadId} | ${t!.subject}`, 20)
console.log(r.ok, r.result.slice(0, 400))
process.exit(0)
