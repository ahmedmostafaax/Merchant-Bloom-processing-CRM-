-- Reversals (chargebacks, fee reversals, clawbacks) arrive as negative residual lines. They are kept
-- with the reason the file gave, and an unreferenced negative is queued instead of guessed at.

alter table residual_lines add column if not exists reason text;

alter table exceptions drop constraint if exists exceptions_type_check;
alter table exceptions add constraint exceptions_type_check
  check (type in ('MISSING_ASSIGNMENT','UNKNOWN_ACCOUNT','ZERO_SPLIT','INVALID_SPLIT','HOUSE_ACCOUNT','UNREFERENCED_ADJUSTMENT'));
