-- Local Wikshi can run on the user's own AI account (ChatGPT, OpenRouter).
alter table accounts drop constraint if exists accounts_provider_check;
alter table accounts add constraint accounts_provider_check check (provider in ('google','notion','openrouter','chatgpt'));
