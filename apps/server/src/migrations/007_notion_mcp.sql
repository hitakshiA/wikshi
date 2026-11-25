-- Notion through its hosted MCP server: PKCE verifiers for the OAuth round trip,
-- and a small key/value store for the app's own client registration.
alter table oauth_states add column if not exists code_verifier text;
create table if not exists app_kv (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
