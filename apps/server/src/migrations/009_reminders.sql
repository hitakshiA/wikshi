-- Reminders the user asked for ("remind me at 4 to call Raj"): they take over the lens when due.
create table if not exists reminders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  text text not null,
  due_at timestamptz not null,
  link text,
  source text not null default 'voice',
  status text not null default 'open' check (status in ('open','shown','done','cancelled')),
  created_at timestamptz not null default now(),
  shown_at timestamptz
);
create index if not exists reminders_due on reminders (due_at) where status = 'open';
