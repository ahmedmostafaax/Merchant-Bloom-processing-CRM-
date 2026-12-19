-- Phase B: B1 signing and vault, B2 processor mapping and migration, B3 support/disputes/equipment.

-- ---------------------------------------------------------------- B1: signing

-- The merchant is entered once here; submitting it creates/updates the business record.
create table if not exists merchant_intakes (
  id uuid primary key default gen_random_uuid(),
  business_id uuid references businesses(id),
  status text not null default 'draft' check (status in ('draft','submitted')),
  payload jsonb not null,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  submitted_at timestamptz
);

create table if not exists agreements (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id),
  version integer not null default 1,
  status text not null default 'draft' check (status in ('draft','sent','signed','countersigned','void')),
  provider text not null default 'manual',
  envelope_id text,
  sent_at timestamptz,
  signed_at timestamptz,
  verified_at timestamptz,
  verified_by uuid references users(id),
  document_id uuid,
  notes text,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  unique (business_id, version)
);

-- Provider callbacks land here first. The provider event id is unique, so a replayed callback
-- updates the same row instead of creating a second signed record.
create table if not exists signature_events (
  id bigserial primary key,
  provider text not null,
  provider_event_id text not null unique,
  envelope_id text,
  kind text not null,
  payload jsonb,
  received_at timestamptz not null default now()
);

-- Identity, tax and bank files live encrypted at rest, in their own table, reachable only through
-- an explicit grant and never through the ordinary document list.
create table if not exists secure_documents (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id),
  kind text not null check (kind in ('identity','tax','bank','agreement','other')),
  name text not null,
  mime_type text,
  byte_size integer,
  sha256 text not null,
  iv bytea not null,
  tag bytea not null,
  ciphertext bytea not null,
  uploaded_by uuid references users(id),
  created_at timestamptz not null default now()
);

create table if not exists secure_document_grants (
  document_id uuid not null references secure_documents(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  granted_by uuid references users(id),
  granted_at timestamptz not null default now(),
  reason text,
  primary key (document_id, user_id)
);

create table if not exists secure_document_access (
  id bigserial primary key,
  document_id uuid not null references secure_documents(id) on delete cascade,
  user_id uuid references users(id),
  action text not null,
  at timestamptz not null default now()
);

-- ---------------------------------------------------------------- B2: processors and migration

create table if not exists processor_sources (
  id uuid primary key default gen_random_uuid(),
  processor text not null unique,
  program text,
  access_method text not null default 'unknown' check (access_method in ('api','file','manual','unknown')),
  entitlement_status text not null default 'unconfirmed' check (entitlement_status in ('unconfirmed','confirmed','denied')),
  credentials_needed text,
  latency_note text,
  history_note text,
  cost_note text,
  verified_at timestamptz,
  verified_by uuid references users(id),
  notes text,
  created_at timestamptz not null default now()
);

create table if not exists processor_capabilities (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references processor_sources(id) on delete cascade,
  data_type text not null check (data_type in ('boarding','application_status','settled_volume','deposits','chargebacks','residual')),
  available text not null default 'unknown' check (available in ('yes','no','unknown')),
  method text,
  latency_note text,
  notes text,
  unique (source_id, data_type)
);

create table if not exists migration_runs (
  id uuid primary key default gen_random_uuid(),
  source_processor text not null,
  tracker_filename text not null,
  content_hash text not null,
  status text not null default 'staged' check (status in ('staged','validated','committed','rolled_back')),
  totals jsonb,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  committed_at timestamptz,
  rolled_back_at timestamptz,
  notes text
);

create table if not exists migration_rows (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references migration_runs(id) on delete cascade,
  row_no integer not null,
  raw jsonb not null,
  normalized jsonb,
  matched_account_id uuid references processing_accounts(id),
  created_account_id uuid references processing_accounts(id),
  match_status text not null check (match_status in ('new','matched','unmatched','conflict')),
  message text
);

create table if not exists shadow_closes (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references migration_runs(id) on delete cascade,
  month text not null,
  source_total_cents bigint not null,
  system_total_cents bigint not null,
  delta_cents bigint not null,
  note text,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- B3: support, disputes, equipment

create table if not exists support_cases (
  id uuid primary key default gen_random_uuid(),
  subject text not null,
  body text,
  from_email text,
  business_id uuid references businesses(id),
  processing_account_id uuid references processing_accounts(id),
  contact_id uuid references contacts(id),
  route_status text not null default 'routed' check (route_status in ('routed','needs_review')),
  candidates jsonb,
  priority text not null default 'normal' check (priority in ('low','normal','high','urgent')),
  status text not null default 'open' check (status in ('open','waiting','resolved','closed')),
  accountable_user_id uuid references users(id),
  response_target_at timestamptz,
  first_response_at timestamptz,
  escalation_level integer not null default 0,
  checklist jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

create table if not exists support_case_events (
  id bigserial primary key,
  case_id uuid not null references support_cases(id) on delete cascade,
  at timestamptz not null default now(),
  actor_user_id uuid references users(id),
  actor_email text,
  kind text not null,
  note text
);

create table if not exists disputes (
  id uuid primary key default gen_random_uuid(),
  case_number text not null unique,
  processing_account_id uuid references processing_accounts(id),
  amount_cents bigint not null,
  reason_code text,
  received_at timestamptz not null,
  evidence_due_at timestamptz not null,
  source_timezone text not null default 'America/New_York',
  submitted_at timestamptz,
  submission_receipt text,
  outcome text not null default 'pending' check (outcome in ('pending','won','lost','withdrawn')),
  outcome_at timestamptz,
  evidence_notes text,
  created_at timestamptz not null default now()
);

alter table terminals add column if not exists delivered_on date;
alter table terminals add column if not exists replacement_cost_cents bigint;
alter table terminals add column if not exists contract_exit_on date;

create table if not exists equipment_events (
  id bigserial primary key,
  terminal_id uuid not null references terminals(id) on delete cascade,
  at timestamptz not null default now(),
  kind text not null check (kind in ('ordered','delivered','installed','returned','replaced','lost','note')),
  note text,
  cost_cents bigint,
  actor_user_id uuid references users(id)
);

-- ---------------------------------------------------------------- B5: operations

create table if not exists ops_checks (
  id bigserial primary key,
  kind text not null,
  at timestamptz not null default now(),
  ok boolean not null,
  detail text
);

create table if not exists app_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
