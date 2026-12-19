-- A5/A7 refinements
-- 1. House accounts are visible in the exception queue (they are not "unresolved", so they never
--    count toward the unresolved total, but the owner can see what went to the house and why).
alter table exceptions drop constraint if exists exceptions_type_check;
alter table exceptions add constraint exceptions_type_check
  check (type in ('MISSING_ASSIGNMENT','UNKNOWN_ACCOUNT','ZERO_SPLIT','INVALID_SPLIT','HOUSE_ACCOUNT'));

-- 2. Every exception keeps its own history: who owned it, who noted what, who resolved it.
create table if not exists exception_events (
  id bigserial primary key,
  exception_id uuid not null references exceptions(id) on delete cascade,
  at timestamptz not null default now(),
  actor_user_id uuid references users(id),
  actor_email text,
  kind text not null check (kind in ('created','owner_assigned','note','resolved','reopened','updated')),
  note text,
  from_value text,
  to_value text
);
create index if not exists exception_events_exception_idx on exception_events (exception_id, at);

-- 3. Holds cover the documents that actually gate a payout: the tax form, the bank evidence,
--    the statement itself, plus the shortfall.
alter table holds drop constraint if exists holds_kind_check;
alter table holds add constraint holds_kind_check
  check (kind in ('SHORTFALL','TAX_FORM','BANK_EVIDENCE','STATEMENT','OTHER_DOCUMENT','DOCUMENT'));
