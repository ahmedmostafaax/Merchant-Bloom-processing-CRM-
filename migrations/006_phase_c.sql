-- Phase C: optional enhancements C1-C10.

-- C1 statement review / quote check
create table if not exists statement_reviews (
  id uuid primary key default gen_random_uuid(),
  business_id uuid references businesses(id),
  processing_account_id uuid references processing_accounts(id),
  processor text not null,
  month text not null,
  volume_cents bigint not null default 0,
  txn_count integer not null default 0,
  quoted_bps numeric(7,4) not null default 0,
  quoted_per_txn_cents bigint not null default 0,
  actual_markup_cents bigint not null default 0,
  expected_markup_cents bigint not null default 0,
  variance_cents bigint not null default 0,
  status text not null default 'ok' check (status in ('ok','flagged')),
  notes text,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);

-- C2 schedule audit
create table if not exists schedule_audits (
  id uuid primary key default gen_random_uuid(),
  processor text not null,
  month text not null,
  item text not null,
  agreed_rate_cents bigint not null,
  charged_rate_cents bigint not null,
  base_units integer not null,
  affected_pct numeric(5,2) not null default 100,
  difference_cents bigint not null default 0,
  flagged_cents bigint not null default 0,
  recovered_cents bigint not null default 0,
  open_cents bigint not null default 0,
  status text not null default 'open' check (status in ('open','partially_recovered','recovered','written_off')),
  notes text,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);

create table if not exists schedule_audit_recoveries (
  id uuid primary key default gen_random_uuid(),
  audit_id uuid not null references schedule_audits(id) on delete cascade,
  amount_cents bigint not null,
  realised boolean not null default false,
  note text,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);

-- C3 feed incidents vs attrition
create table if not exists feed_incidents (
  id uuid primary key default gen_random_uuid(),
  processor text not null,
  first_quiet_month text not null,
  account_count integer not null default 0,
  status text not null default 'open' check (status in ('open','resolved')),
  note text,
  detected_at timestamptz not null default now(),
  resolved_at timestamptz,
  unique (processor, first_quiet_month)
);

create table if not exists feed_incident_accounts (
  incident_id uuid not null references feed_incidents(id) on delete cascade,
  processing_account_id uuid not null references processing_accounts(id) on delete cascade,
  last_line_month text,
  primary key (incident_id, processing_account_id)
);

-- C9 daily owner actions
create table if not exists owner_action_dismissals (
  id uuid primary key default gen_random_uuid(),
  action_key text not null unique,
  dismissed_by uuid references users(id),
  dismissed_at timestamptz not null default now(),
  note text
);

-- C4 controlled automation (drafts only)
create table if not exists reply_drafts (
  id uuid primary key default gen_random_uuid(),
  support_case_id uuid references support_cases(id) on delete cascade,
  kind text not null default 'support_reply' check (kind in ('support_reply','reminder','statement_request')),
  to_address text,
  subject text,
  body text not null,
  status text not null default 'draft' check (status in ('draft','approved','discarded')),
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  approved_by uuid references users(id),
  approved_at timestamptz
);

-- C7 rule / contract change simulation
create table if not exists change_simulations (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('schedule_a','partner_split')),
  title text,
  params jsonb not null,
  months text[] not null,
  result jsonb not null,
  status text not null default 'draft' check (status in ('draft','accepted','rejected')),
  effective_from date,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  decided_by uuid references users(id),
  decided_at timestamptz
);

-- C8 service cost by location
create table if not exists service_costs (
  id uuid primary key default gen_random_uuid(),
  location_id uuid references locations(id),
  processing_account_id uuid references processing_accounts(id),
  kind text not null check (kind in ('support_time','terminal_subsidy','return','freight','other')),
  amount_cents bigint not null default 0,
  minutes integer,
  at date not null default current_date,
  note text,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);

create table if not exists merchant_exits (
  id uuid primary key default gen_random_uuid(),
  processing_account_id uuid not null references processing_accounts(id),
  reason text not null,
  outcome text not null,
  at date not null default current_date,
  notes text,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);

-- C10 continuity
create table if not exists continuity_plans (
  id uuid primary key default gen_random_uuid(),
  scope text not null check (scope in ('processor','employee')),
  key text not null,
  standby_contact text,
  manual_fallback text,
  recovery_steps jsonb not null default '[]'::jsonb,
  updated_by uuid references users(id),
  updated_at timestamptz not null default now(),
  unique (scope, key)
);

create table if not exists continuity_rehearsals (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references continuity_plans(id) on delete cascade,
  at timestamptz not null default now(),
  outcome text not null,
  notes text,
  ran_by uuid references users(id)
);

-- C5 portfolio acquisition (separate workspace)
create table if not exists acquisition_deals (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  status text not null default 'draft' check (status in ('draft','approved','merged','rejected')),
  acquisition_cost_cents bigint not null default 0,
  terminal_liabilities_cents bigint not null default 0,
  transfer_rights text,
  approved_by uuid references users(id),
  approved_at timestamptz,
  merged_at timestamptz,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);

create table if not exists acquisition_accounts (
  id uuid primary key default gen_random_uuid(),
  deal_id uuid not null references acquisition_deals(id) on delete cascade,
  anonymised_ref text not null,
  group_name text,
  processor text,
  verified boolean not null default false,
  monthly_cents jsonb not null default '{}'::jsonb,
  churned boolean not null default false,
  terminal_units integer not null default 0,
  unique (deal_id, anonymised_ref)
);

-- C6 portals
create table if not exists portal_links (
  id uuid primary key default gen_random_uuid(),
  token text not null unique,
  kind text not null check (kind in ('merchant','partner_lead')),
  business_id uuid references businesses(id),
  partner_id uuid references partners(id),
  scopes text[] not null default '{}',
  expires_at timestamptz,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create table if not exists portal_events (
  id bigserial primary key,
  portal_link_id uuid references portal_links(id) on delete set null,
  at timestamptz not null default now(),
  action text not null,
  detail text
);
