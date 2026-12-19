-- Security hardening: TOTP replay protection and an explicit overpayment hold kind.

alter table users add column if not exists mfa_last_counter bigint;

alter table holds drop constraint if exists holds_kind_check;
alter table holds add constraint holds_kind_check
  check (kind in ('SHORTFALL','TAX_FORM','BANK_EVIDENCE','STATEMENT','OTHER_DOCUMENT','DOCUMENT','OVERPAYMENT'));

create index if not exists login_attempts_ip_idx on login_attempts (ip, at);
