-- Column mapping for file imports, a versioned record of how a provider's file was read, and a home
-- for settled-volume rows so a volume feed can post without pretending to be a residual line.

create table if not exists column_mappings (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  kind text not null check (kind in ('residuals','deposits','chargebacks','settled_volume')),
  version int not null,
  mapping jsonb not null,
  headers text[] not null default '{}',
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  unique (provider, kind, version)
);

-- An import keeps the mapping it used, so an old file can be read back exactly as it was read then.
alter table import_batches add column if not exists mapping_id uuid references column_mappings(id);

create table if not exists settled_volume (
  id uuid primary key default gen_random_uuid(),
  processor text not null,
  mid text not null,
  month text not null,
  batch_reference text not null,
  settlement_date date,
  gross_cents bigint not null default 0,
  refund_cents bigint not null default 0,
  net_cents bigint not null default 0,
  transaction_count int not null default 0,
  source text not null default 'api' check (source in ('api','file')),
  sync_run_id uuid references sync_runs(id),
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  unique (processor, mid, batch_reference)
);

create index if not exists settled_volume_month_idx on settled_volume (processor, month);

-- The SFTP transport is a third way in, so a run can carry it.
alter table sync_runs drop constraint if exists sync_runs_transport_check;
alter table sync_runs add constraint sync_runs_transport_check check (transport in ('file','api','sftp'));

-- SFTP settings are not secrets except the password or key, which lives in the encrypted credential.
alter table provider_configs add column if not exists sftp jsonb not null default '{}'::jsonb;
-- Money units per feed, because a provider's docs do not always say: { "settled_volume": "dollars" }.
alter table provider_configs add column if not exists amount_units jsonb not null default '{}'::jsonb;
