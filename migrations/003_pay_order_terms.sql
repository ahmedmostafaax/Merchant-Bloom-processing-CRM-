-- A pay order version holds terms for several partners at the same tier (seq 1 is
-- "the partner on the account" for every ISO), so seq alone is not unique within a version.

alter table pay_order_terms drop constraint if exists pay_order_terms_pay_order_version_id_seq_key;

create unique index if not exists pay_order_terms_unique on pay_order_terms (pay_order_version_id, seq, partner_id, basis, pct);
