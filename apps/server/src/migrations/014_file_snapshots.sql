-- The text of a Doc or Slides deck as Wikshi last read it, so a brief can say what changed since
-- ("hiring plan moved to the appendix"). Drive's own revisions can't: a Slides revision exports
-- as the current text. One row per read, the latest few kept, nothing older than 30 days.
create table if not exists file_snapshots (
  id bigserial primary key,
  user_id uuid not null references users(id) on delete cascade,
  file_id text not null,
  text text not null,
  taken_at timestamptz not null default now()
);
create index if not exists file_snapshots_lookup on file_snapshots (user_id, file_id, taken_at desc);
