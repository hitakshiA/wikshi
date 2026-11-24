-- Promise follow-through: when Wikshi last prepared a due card (you owe) or a nudge (they owe).
alter table commitments add column if not exists carded_at timestamptz;
