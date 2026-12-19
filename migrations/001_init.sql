-- Merchant Bloom processing CRM - initial schema (Phase A: A1-A8)
-- Money is stored as integer cents (bigint). MIDs are text.

create table if not exists partners (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  name text not null,
  kind text not null check (kind in ('ISO','REFERRAL','HOUSE')),
  default_split_pct numeric(7,4) not null default 0 check (default_split_pct >= 0 and default_split_pct <= 100),
  status text not null default 'active' check (status in ('active','inactive')),
  created_at timestamptz not null default now()
);

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  name text not null,
  role text not null check (role in ('OWNER','EDITOR','ISO','REFERRAL')),
  partner_id uuid references partners(id),
  password_hash text not null,
  mfa_secret text,
  mfa_enabled boolean not null default false,
  status text not null default 'active' check (status in ('active','revoked')),
  session_epoch integer not null default 1,
  last_login_at timestamptz,
  created_at timestamptz not null default now(),
  constraint partner_required check ((role in ('ISO','REFERRAL')) = (partner_id is not null))
);

create table if not exists legal_owners (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  entity_type text not null default 'LLC' check (entity_type in ('LLC','CORP','SOLE_PROP','PARTNERSHIP','OTHER')),
  tax_id_last4 text,
  email text,
  phone text,
  notes text,
  created_at timestamptz not null default now()
);

create table if not exists businesses (
  id uuid primary key default gen_random_uuid(),
  legal_name text not null,
  dba_name text,
  legal_owner_id uuid references legal_owners(id),
  status text not null default 'active' check (status in ('lead','active','inactive','closed')),
  created_at timestamptz not null default now()
);

create table if not exists business_owners (
  business_id uuid not null references businesses(id) on delete cascade,
  legal_owner_id uuid not null references legal_owners(id) on delete cascade,
  is_primary boolean not null default false,
  since date,
  primary key (business_id, legal_owner_id)
);

create table if not exists contacts (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  name text not null,
  role text,
  email text,
  phone text,
  created_at timestamptz not null default now()
);

create table if not exists locations (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id) on delete cascade,
  name text not null,
  line1 text,
  city text,
  region text,
  postal_code text,
  country text default 'US',
  opened_on date,
  closed_on date,
  created_at timestamptz not null default now(),
  unique (business_id, name)
);

create table if not exists processing_accounts (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses(id),
  location_id uuid references locations(id),
  processor text not null,
  mid text not null,
  status text not null default 'pending' check (status in ('pending','active','closed')),
  opened_on date,
  closed_on date,
  house_approved boolean not null default false,
  notes text,
  created_at timestamptz not null default now(),
  unique (processor, mid),
  constraint mid_is_digits check (mid ~ '^[0-9]+$')
);

create table if not exists terminals (
  id uuid primary key default gen_random_uuid(),
  processing_account_id uuid not null references processing_accounts(id) on delete cascade,
  serial text not null unique,
  model text,
  status text not null default 'installed' check (status in ('ordered','shipped','installed','returned','lost')),
  installed_on date,
  returned_on date,
  created_at timestamptz not null default now()
);

create table if not exists assignments (
  id uuid primary key default gen_random_uuid(),
  processing_account_id uuid not null references processing_accounts(id) on delete cascade,
  partner_id uuid not null references partners(id),
  split_pct numeric(7,4) not null check (split_pct >= 0 and split_pct <= 100),
  effective_from date not null,
  effective_to date,
  source text not null default 'manual',
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  check (effective_to is null or effective_to >= effective_from)
);
create unique index if not exists assignments_one_open on assignments(processing_account_id) where effective_to is null;

create table if not exists leads (
  id uuid primary key default gen_random_uuid(),
  business_name text not null,
  contact_name text,
  email text,
  phone text,
  source text,
  stage text not null default 'QUALIFICATION' check (stage in ('QUALIFICATION','DOCUMENTATION','SUBMISSION','APPROVAL','INSTALLATION','FIRST_SETTLED_SALE','FIRST_MATCHED_RESIDUAL','LOST')),
  partner_id uuid references partners(id),
  owner_user_id uuid references users(id),
  business_id uuid references businesses(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists lead_stage_history (
  id uuid primary key default gen_random_uuid(),
  lead_id uuid not null references leads(id) on delete cascade,
  from_stage text,
  to_stage text not null,
  reason text,
  changed_by uuid references users(id),
  changed_at timestamptz not null default now()
);

create table if not exists import_batches (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('accounts','residuals','bank')),
  processor text,
  month text,
  filename text not null,
  content_hash text not null,
  row_count integer not null default 0,
  status text not null default 'staged' check (status in ('staged','posted','duplicate','rejected')),
  uploaded_by uuid references users(id),
  created_at timestamptz not null default now(),
  posted_at timestamptz,
  note text
);

create table if not exists import_rows (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references import_batches(id) on delete cascade,
  row_no integer not null,
  line_id text,
  raw jsonb not null,
  status text not null check (status in ('posted','duplicate','changed','invalid','held')),
  message text,
  residual_line_id uuid,
  created_at timestamptz not null default now()
);

create table if not exists residual_lines (
  id uuid primary key default gen_random_uuid(),
  processing_account_id uuid not null references processing_accounts(id),
  processor text not null,
  mid text not null,
  month text not null,
  source_line_id text not null,
  net_cents bigint not null,
  kind text not null default 'original' check (kind in ('original','adjustment')),
  parent_line_id uuid references residual_lines(id),
  batch_id uuid references import_batches(id),
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);
create unique index if not exists residual_original_uniq on residual_lines(processor, mid, month, source_line_id) where kind = 'original';
create index if not exists residual_month_idx on residual_lines(month);

create table if not exists corrections (
  id uuid primary key default gen_random_uuid(),
  residual_line_id uuid not null references residual_lines(id),
  old_cents bigint not null,
  new_cents bigint not null,
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  requested_by uuid references users(id),
  requested_at timestamptz not null default now(),
  decided_by uuid references users(id),
  decided_at timestamptz,
  adjustment_line_id uuid references residual_lines(id),
  note text
);

create table if not exists exceptions (
  id uuid primary key default gen_random_uuid(),
  type text not null check (type in ('MISSING_ASSIGNMENT','UNKNOWN_ACCOUNT','ZERO_SPLIT','INVALID_SPLIT')),
  status text not null default 'open' check (status in ('open','resolved','waived')),
  processor text,
  mid text,
  month text,
  processing_account_id uuid references processing_accounts(id),
  partner_id uuid references partners(id),
  import_row_id uuid references import_rows(id),
  amount_cents bigint not null default 0,
  owner_user_id uuid references users(id),
  note text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references users(id),
  resolution_note text
);
create unique index if not exists exceptions_open_uniq on exceptions(type, coalesce(processor,''), coalesce(mid,''), coalesce(month,'')) where status = 'open';

create table if not exists pay_order_versions (
  id uuid primary key default gen_random_uuid(),
  month text not null,
  version integer not null,
  status text not null default 'draft' check (status in ('draft','published','superseded')),
  basis_total_cents bigint not null default 0,
  partner_total_cents bigint not null default 0,
  house_total_cents bigint not null default 0,
  effective_from date,
  effective_to date,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  published_by uuid references users(id),
  published_at timestamptz,
  unique (month, version)
);

create table if not exists pay_order_terms (
  id uuid primary key default gen_random_uuid(),
  pay_order_version_id uuid not null references pay_order_versions(id) on delete cascade,
  seq integer not null,
  partner_id uuid not null references partners(id),
  basis text not null check (basis in ('GROSS','BALANCE')),
  pct numeric(7,4) not null check (pct >= 0 and pct <= 100),
  unique (pay_order_version_id, seq)
);

create table if not exists pay_order_lines (
  id uuid primary key default gen_random_uuid(),
  pay_order_version_id uuid not null references pay_order_versions(id) on delete cascade,
  residual_line_id uuid references residual_lines(id),
  partner_id uuid references partners(id),
  seq integer,
  gross_cents bigint not null,
  partner_cents bigint not null,
  house_cents bigint not null,
  note text
);

create table if not exists deposits (
  id uuid primary key default gen_random_uuid(),
  processor text not null,
  month text not null,
  reference text not null,
  amount_cents bigint not null,
  status text not null default 'unapplied' check (status in ('unapplied','applied')),
  applied_at timestamptz,
  applied_by uuid references users(id),
  created_at timestamptz not null default now(),
  unique (processor, month, reference)
);

create table if not exists deposit_applications (
  id uuid primary key default gen_random_uuid(),
  deposit_id uuid not null references deposits(id),
  processor text not null,
  month text not null,
  expected_cents bigint not null,
  gap_before bigint not null,
  gap_after bigint not null,
  created_at timestamptz not null default now(),
  applied_by uuid references users(id)
);

create table if not exists holds (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('SHORTFALL','DOCUMENT')),
  processor text,
  month text,
  partner_id uuid references partners(id),
  reason text not null,
  status text not null default 'open' check (status in ('open','cleared','verified')),
  amount_cents bigint not null default 0,
  created_at timestamptz not null default now(),
  cleared_at timestamptz,
  cleared_by uuid references users(id),
  verified_at timestamptz,
  verified_by uuid references users(id)
);

create table if not exists payouts (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references partners(id),
  month text not null,
  amount_cents bigint not null,
  status text not null default 'simulated_released' check (status in ('simulated_released')),
  idempotency_key text not null unique,
  released_by uuid references users(id),
  released_at timestamptz not null default now(),
  note text
);

create table if not exists documents (
  id uuid primary key default gen_random_uuid(),
  business_id uuid references businesses(id),
  location_id uuid references locations(id),
  processing_account_id uuid references processing_accounts(id),
  name text not null,
  storage_key text not null,
  mime_type text,
  byte_size bigint,
  uploaded_by uuid references users(id),
  created_at timestamptz not null default now()
);

create table if not exists audit_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  actor_user_id uuid,
  actor_email text,
  actor_role text,
  action text not null,
  entity_type text,
  entity_id text,
  before jsonb,
  after jsonb,
  ip text,
  user_agent text,
  note text
);

create table if not exists login_attempts (
  id bigserial primary key,
  at timestamptz not null default now(),
  email text,
  ok boolean not null,
  ip text,
  reason text
);
