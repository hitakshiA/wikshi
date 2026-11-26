import { sql } from '../../src/db.ts'
const [u] = await sql<{ id: string }[]>`select id from users where email like 'thatspace%'`
const rows = await sql<{ type: string; status: string; title: string; claims: string | null; draft: string | null }[]>`
  select type, status, payload->>'title' as title, payload->>'claims' as claims, left(payload->>'draft', 160) as draft from cards where user_id = ${u!.id} and status in ('ready','shown') order by priority desc`
for (const r of rows) console.log(`[${r.type}] ${r.title} | ${r.claims ?? ''} | ${(r.draft ?? '').replace(/\n/g, ' / ')}`)
console.log('count', rows.length)
process.exit(0)
