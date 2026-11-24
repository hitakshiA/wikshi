// One-off: collapse duplicate open promises (same thread, direction, person) to the newest,
// deleting the rest here and moving their Notion pages to the trash.
import { sql } from '../src/db.ts'
import { notionFor } from '../src/notion/notion.ts'
const dups = await sql<{ id: string; userId: string; notionPageId: string | null }[]>`
  select id, user_id, notion_page_id from (
    select id, user_id, notion_page_id, row_number() over (partition by user_id, source_ref, owner, person_email order by created_at desc) rn
    from commitments where status = 'open') x where rn > 1`
for (const d of dups) {
  const n = d.notionPageId ? await notionFor(d.userId) : null
  if (n && d.notionPageId) await n.pages.update({ page_id: d.notionPageId, in_trash: true })
  await sql`delete from commitments where id = ${d.id}`
}
console.log('removed duplicates:', dups.length)
await sql.end()
