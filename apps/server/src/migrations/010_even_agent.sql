-- "Hey Even" answered by Wikshi: Even AI's Add Agent setting calls us with a bearer token.
-- Only a hash of the token is kept; the token itself is shown to the user once.
create table if not exists even_agent_tokens (
  user_id uuid primary key references users(id) on delete cascade,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
