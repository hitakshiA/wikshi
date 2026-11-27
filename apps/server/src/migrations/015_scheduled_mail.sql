-- Mail Wikshi does later: an email the user said to send at a time ("send it at 8 tomorrow"),
-- and a thread snoozed out of the inbox until a time ("bring this back Monday").
create table if not exists scheduled_mail (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  kind text not null check (kind in ('send', 'unsnooze')),
  payload jsonb not null,
  due_at timestamptz not null,
  status text not null default 'pending' check (status in ('pending', 'done', 'cancelled', 'failed')),
  error text,
  created_at timestamptz not null default now()
);
create index if not exists scheduled_mail_due on scheduled_mail (due_at) where status = 'pending';
