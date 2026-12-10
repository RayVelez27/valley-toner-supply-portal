-- Serverless support: functions share no memory, so rate limits and locks live in Postgres.

create table rate_hits (
  key text not null,
  at  timestamptz not null default now()
);
create index rate_hits_key_idx on rate_hits (key, at);

-- Named leases. A row whose expires_at has passed is free to take.
create table locks (
  name       text primary key,
  token      text not null,
  expires_at timestamptz not null
);

alter table rate_hits enable row level security;
alter table locks     enable row level security;
