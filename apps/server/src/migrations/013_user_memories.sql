-- Memory the user hands over on purpose ("remember that Dana handles legal at Northwind").
-- Separate from `memories`, which holds writing style Wikshi learned from edits.
drop index if exists memories_user;
create table if not exists user_memories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  text text not null,
  source text not null default 'voice',
  created_at timestamptz not null default now()
);
create index if not exists user_memories_user on user_memories (user_id, created_at desc);
