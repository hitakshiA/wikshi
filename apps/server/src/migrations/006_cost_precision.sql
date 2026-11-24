-- Spend is tracked to fractions of a cent (one Haiku call costs far less than a cent).
alter table budget alter column llm_cents type numeric(12,4) using llm_cents::numeric;
