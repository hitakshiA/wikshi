-- Activity log: steps the user reversed from the phone.
alter table executions add column if not exists reversed_at timestamptz;
