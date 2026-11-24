-- Demo world: which storyline beats have played (reset per judge session).
create table if not exists world_beats (
  user_id uuid not null references users(id) on delete cascade,
  beat text not null,
  played_at timestamptz not null default now(),
  primary key (user_id, beat)
);
