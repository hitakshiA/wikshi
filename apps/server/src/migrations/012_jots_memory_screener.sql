-- Jots: a few words said during a meeting, kept for the follow-up. Nobody else is recorded.
create table if not exists jots (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  gcal_event_id text,
  event_title text,
  text text not null,
  created_at timestamptz not null default now()
);
create index if not exists jots_user_event on jots (user_id, gcal_event_id);

-- The screener: people who wrote for the first time, and what the user decided.
create table if not exists screened (
  user_id uuid not null references users(id) on delete cascade,
  email text not null,
  verdict text not null check (verdict in ('pending','in','out')),
  name text,
  updated_at timestamptz not null default now(),
  primary key (user_id, email)
);

-- held: a card from a first-time sender, waiting on the screener
alter table cards drop constraint if exists cards_status_check;
alter table cards add constraint cards_status_check check (status in ('ready','shown','approved','executing','executed','failed','expired','dismissed','snoozed','held'));
