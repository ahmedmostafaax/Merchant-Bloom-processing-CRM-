-- Runtime state that has to survive a restart and be shared by every instance.

-- The public lead form's rate limit used to be an array in one process: two instances meant two
-- allowances, and a restart meant a fresh one. The bucket is the limit name, the row is one hit.
create table if not exists rate_limit_hits (
  id bigserial primary key,
  bucket text not null,
  at timestamptz not null default now()
);
create index if not exists rate_limit_hits_lookup on rate_limit_hits (bucket, at);

-- The global sign-in failure budget is counted over the same window on every instance.
create index if not exists login_attempts_at_idx on login_attempts (at);

-- What the payout provider answered when money was released (simulated today: the reference records
-- that the adapter ran and what it returned, so a real provider slots in without a schema change).
alter table payouts add column if not exists payout_reference text;
