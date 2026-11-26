-- the sender's display name ("Launch Weekly"), next to their address in last_from
alter table threads add column if not exists last_from_name text;
