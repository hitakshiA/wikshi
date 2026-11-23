import postgres from 'postgres'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { config } from './config.ts'
import { log } from './log.ts'

export const sql = postgres(config.DATABASE_URL, {
  max: 10,
  onnotice: () => {},
  transform: postgres.camel,
})

/** Applies src/migrations/*.sql in name order, once each, inside a transaction. */
export async function migrate() {
  await sql`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`
  const dir = join(import.meta.dirname, 'migrations')
  const files = (await readdir(dir)).filter(f => f.endsWith('.sql')).sort()
  const done = new Set((await sql<{ name: string }[]>`select name from schema_migrations`).map(r => r.name))
  for (const f of files) {
    if (done.has(f)) continue
    const body = await readFile(join(dir, f), 'utf8')
    await sql.begin(async tx => {
      await tx.unsafe(body)
      await tx`insert into schema_migrations (name) values (${f})`
    })
    log.info({ migration: f }, 'migration applied')
  }
}
