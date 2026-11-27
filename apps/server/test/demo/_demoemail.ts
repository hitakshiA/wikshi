import { sql } from '../../src/db.ts'
const [u] = await sql<{ email: string }[]>`select email from users where id::text like 'd8dc7d32%'`
process.stdout.write(u!.email); process.exit(0)
