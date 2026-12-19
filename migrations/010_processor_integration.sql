-- Processor integration layer: one config per provider, encrypted credentials, sync runs.
--
-- Nothing here is provider-specific SQL: the three adapters live in server/domain/processors and their
-- defaults are data. A config row starts empty, which is what makes the API transport report
-- "not configured" instead of guessing at a URL or an auth header.

create table if not exists provider_configs (
  id uuid primary key default gen_random_uuid(),
  provider text not null unique,
  display_name text not null,
  -- Everything below is supplied by the client's provider documentation. NULL means "we do not know
  -- it yet", which is the honest state until that documentation arrives.
  -- The name this processor's rows carry in the residual files and in this book. Defaults to the
  -- adapter label; set it when the client's exports call the processor something else.
  processor_name text,
  environment text,
  base_url text,
  auth_scheme text not null default 'unverified' check (auth_scheme in ('unverified','header','bearer','query','basic')),
  auth_field text,
  pagination jsonb not null default '{}'::jsonb,
  rate_limit jsonb not null default '{}'::jsonb,
  endpoints jsonb not null default '{}'::jsonb,
  field_map jsonb not null default '{}'::jsonb,
  -- The credential itself, encrypted with VAULT_KEY through the securestore path. Never returned.
  credential_iv bytea,
  credential_tag bytea,
  credential_ciphertext bytea,
  credential_fields text[] not null default '{}',
  updated_by uuid references users(id),
  updated_at timestamptz not null default now(),
  last_test_at timestamptz,
  last_test_status text,
  last_test_detail text
);

create table if not exists sync_runs (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  transport text not null check (transport in ('file','api')),
  data_type text not null default 'residual',
  status text not null check (status in ('running','ok','partial','failed','not_configured')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  rows_fetched int not null default 0,
  rows_accepted int not null default 0,
  rows_rejected int not null default 0,
  reject_reason text,
  filename text,
  import_batch_id uuid references import_batches(id),
  detail jsonb not null default '{}'::jsonb,
  triggered_by uuid references users(id)
);

create index if not exists sync_runs_provider_idx on sync_runs (provider, started_at desc);

-- One row per (provider, transport) that the screen can always show, even before a first run.
insert into provider_configs (provider, display_name)
values ('payarc', 'PayArc'), ('wow_netevia', 'WOW / Netevia'), ('luqra', 'Luqra')
on conflict (provider) do nothing;
