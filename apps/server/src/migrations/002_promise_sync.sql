-- Promises are mirrored to Notion: track edits that haven't been pushed yet.
alter table commitments add column if not exists updated_at timestamptz not null default now();
alter table commitments add column if not exists notion_synced_at timestamptz;
update commitments set notion_synced_at = now() where notion_page_id is not null;
