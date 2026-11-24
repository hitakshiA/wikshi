-- Wikshi core schema. Minimal data: headers/snippets/summaries only, never full bodies.

create table users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  name text,
  tz text not null default 'UTC',
  is_demo boolean not null default false,
  settings jsonb not null default '{}',
  created_at timestamptz not null default now()
);

create table accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  provider text not null check (provider in ('google','notion')),
  external_id text not null,
  scopes text[] not null default '{}',
  refresh_sealed text,
  access_sealed text,
  access_expires_at timestamptz,
  status text not null default 'active',
  created_at timestamptz not null default now(),
  unique (provider, external_id)
);

create table devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references users(id) on delete cascade,
  token_hash text unique,
  nonce text not null unique,
  label text,
  privacy_mode boolean not null default true,
  paired_at timestamptz,
  last_seen_at timestamptz,
  created_at timestamptz not null default now()
);

create table pair_codes (
  code text primary key,
  device_id uuid not null references devices(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending','confirmed','expired')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table oauth_states (
  state text primary key,
  pair_code text,
  provider text not null,
  user_id uuid references users(id) on delete cascade,
  expires_at timestamptz not null
);

create table sessions (
  id text primary key,
  user_id uuid not null references users(id) on delete cascade,
  expires_at timestamptz not null
);

create table sync_state (
  user_id uuid not null references users(id) on delete cascade,
  source text not null,
  cursor text,
  watch_id text,
  watch_resource text,
  watch_expires_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (user_id, source)
);

create table people (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  email text not null,
  name text,
  org text,
  role text,
  tz text,
  vip boolean not null default false,
  photo_url text,
  tone_notes text,
  last_contact_at timestamptz,
  unique (user_id, email)
);

create table threads (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  gmail_thread_id text not null,
  subject text,
  participants text[] not null default '{}',
  last_message_id text,
  last_from text,
  last_at timestamptz,
  snippet text,
  status text, -- TO_REPLY | AWAITING_THEM | FYI | DONE
  intent text, -- reply | schedule | rsvp | access | comment | travel | none
  summary text,
  analyzed_at timestamptz,
  unique (user_id, gmail_thread_id)
);

create table events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  gcal_event_id text not null,
  title text,
  start_at timestamptz,
  end_at timestamptz,
  attendees jsonb not null default '[]',
  my_response text,
  organizer text,
  meet_link text,
  attachments jsonb not null default '[]',
  status text,
  updated_at timestamptz not null default now(),
  unique (user_id, gcal_event_id)
);

create table commitments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  owner text not null check (owner in ('me','them')),
  person_email text,
  what text not null,
  due_at timestamptz,
  source text not null,
  source_ref text,
  status text not null default 'open' check (status in ('open','done','snoozed')),
  notion_page_id text,
  created_at timestamptz not null default now()
);

create table cards (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  type text not null,
  status text not null default 'ready' check (status in ('ready','shown','approved','executing','executed','failed','expired','dismissed','snoozed')),
  priority int not null default 0,
  risk text not null default 'low',
  moment text,
  dedupe_key text,
  payload jsonb not null,
  plan jsonb not null default '[]',
  confidence real not null default 1,
  snoozed_until timestamptz,
  created_at timestamptz not null default now(),
  shown_at timestamptz,
  decided_at timestamptz,
  expires_at timestamptz,
  unique (user_id, dedupe_key)
);
create index cards_queue on cards (user_id, status, priority desc);

create table executions (
  id uuid primary key default gen_random_uuid(),
  card_id uuid not null references cards(id) on delete cascade,
  step_idx int not null,
  kind text not null,
  request jsonb,
  result jsonb,
  verified boolean,
  error text,
  at timestamptz not null default now(),
  unique (card_id, step_idx)
);

create table memories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  scope_type text not null check (scope_type in ('global','domain','person')),
  scope_value text,
  kind text not null check (kind in ('tone','content','schedule','background')),
  text text not null,
  source_card_id uuid,
  created_at timestamptz not null default now()
);

create table preferences (
  user_id uuid primary key references users(id) on delete cascade,
  doc_text text not null default '',
  style_summary text,
  updated_at timestamptz not null default now()
);

create table autonomy_rules (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  category text not null,
  scope text,
  level int not null default 1,
  streak int not null default 0,
  enabled boolean not null default false,
  unique (user_id, category, scope)
);

create table budget (
  user_id uuid not null references users(id) on delete cascade,
  day date not null,
  interruptions_used int not null default 0,
  llm_cents int not null default 0,
  stt_seconds int not null default 0,
  primary key (user_id, day)
);

create table audit_log (
  id bigserial primary key,
  user_id uuid references users(id) on delete cascade,
  actor text not null check (actor in ('user','agent','auto','system')),
  action text not null,
  target text,
  card_id uuid,
  detail jsonb,
  undo_token text,
  at timestamptz not null default now()
);

create table metrics_daily (
  user_id uuid not null references users(id) on delete cascade,
  day date not null,
  decisions int not null default 0,
  sent_unedited int not null default 0,
  sent_edited int not null default 0,
  minutes_saved_est int not null default 0,
  avg_decision_ms int,
  primary key (user_id, day)
);
