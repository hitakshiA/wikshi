// Prepare one demo thread's card again through the normal pipeline.
import { sql } from '../../src/db.ts'
import { processThread } from '../../src/agent/prepare.ts'
const [t] = await sql<{ id: string }[]>`select t.id from threads t join users u on u.id = t.user_id where u.email = ${process.env.DEMO_EMAIL!.toLowerCase()} and t.subject = ${process.argv[2]!}`
await processThread(t!.id)
console.log('done')
process.exit(0)
