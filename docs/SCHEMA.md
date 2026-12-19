# Database schema

Postgres. Money is always integer cents in a `bigint`; MIDs are `text`; dates are `date` (returned as
`YYYY-MM-DD` strings, never shifted by a timezone).

## Merchant structure (A1)

| table | purpose | invariants |
|---|---|---|
| `legal_owners` | the entity that owns the business | one row per owner entity |
| `businesses` | the merchant business (dba + legal name) | `legal_owner_id` points at the primary owner |
| `business_owners` | owners of a business, many allowed | primary key (business, owner) |
| `contacts` | people at the business | free-form role |
| `locations` | physical locations of the business | unique (business, name) |
| `processing_accounts` | processor + MID at a location | `unique (processor, mid)`, MID digits only, stored as text |
| `terminals` | devices on an account | unique serial |
| `partners` | ISO / referral / house partners | `kind` in ISO, REFERRAL, HOUSE |
| `assignments` | partner + split % with effective dates | at most one open term per account (partial unique index), `effective_to >= effective_from` |

Changing an assignment closes the open term the day before the new one starts. History is never edited.
A change must start after the current term began, otherwise the request is refused (400).

## Access (A3)

| table | purpose |
|---|---|
| `users` | role (OWNER, EDITOR, ISO, REFERRAL), `partner_id` for partner users, `session_epoch`, `status` |
| `login_attempts` | every sign-in attempt with reason |
| `audit_log` | append-only: actor, action, entity, before/after JSON, ip, note |

`session_epoch` is bumped on revoke/restore/password reset; a token minted before the bump stops
working immediately.

## Leads (A2)

`leads` (stage, partner, owner) and `lead_stage_history` (from, to, reason, who, when).

## Imports and residuals (A4)

| table | purpose |
|---|---|
| `import_batches` | one row per file: kind, filename, `content_hash`, status (staged/posted/duplicate), who |
| `import_rows` | one row per source line: raw JSON, status (posted/duplicate/changed/held/invalid), message |
| `residual_lines` | posted money: processor, mid, month, `source_line_id`, `net_cents`, kind (original/adjustment), `parent_line_id` |
| `corrections` | pending/approved/rejected change to one original line, with the adjustment it created |

Invariants:
- `residual_original_uniq` on (processor, mid, month, source_line_id) where kind = 'original' - a line
  can only be posted once.
- A file whose canonical row set (sorted, so reordering does not matter) was imported before is
  recorded as `duplicate` and posts nothing.
- A known line arriving with a different amount creates a `corrections` row and posts nothing.
- Approving a correction inserts an `adjustment` line linked to the original; the original is untouched.

## Exceptions (A5)

`exceptions`: type (MISSING_ASSIGNMENT, ZERO_SPLIT, INVALID_SPLIT, UNKNOWN_ACCOUNT, HOUSE_ACCOUNT), status
(open/resolved/waived), processor, mid, month, `amount_cents`, owner, note. One open exception per
(type, processor, mid) - the amount is updated, not duplicated. Open amounts are excluded from every
pay order and reported as "unresolved".

HOUSE_ACCOUNT rows are informational: a house-approved account's residual is visible in the queue with
its amount, but it does not count toward the unresolved total and does not block anything.

`exception_events` is the per-exception history: created, owner_assigned, note, resolved, reopened,
with the actor and the note. Nothing overwrites a prior entry.

## Pay orders (A6)

`pay_order_versions` (month, version, status draft/published/superseded, totals, effective window),
`pay_order_terms` (ordered tiers: partner, basis GROSS or BALANCE, pct), `pay_order_lines`
(per residual line: gross, partner share, house share).

Publishing a version supersedes the previous published version for that month and closes its
effective window; nothing is deleted.

Terms are priced for the month being closed, not for today: every assignment that overlapped the month
is used. If the partner changed mid-month, the line is split by the days each term was in force (one
row per partner plus the house remainder, each with a "prorated: 40% for 15 of 30 days" note), and
partner + house always equals the gross to the cent.

A month closes when a payout is released for it. After that, imports and corrections for that month
are refused (409) so a closed record never changes underneath the client.

## Deposits, holds, payout (A7)

| table | purpose |
|---|---|
| `deposits` | processor, month, reference, amount, status applied/unapplied; unique (processor, month, reference) |
| `deposit_applications` | one row per application: expected, gap before, gap after |
| `holds` | kind SHORTFALL, TAX_FORM, BANK_EVIDENCE, STATEMENT, OTHER_DOCUMENT, amount, status open/cleared/verified |
| `payouts` | simulated release; `idempotency_key = partner_id:month` is unique |

Expected for a month = sum of posted residual lines (originals + approved adjustments) for that
processor. Gap = expected - applied. A positive gap keeps a SHORTFALL hold open; reaching zero clears
it automatically. DOCUMENT holds clear only when the owner verifies them. Release is refused while any
hold for that month is open.

## Documents

`documents`: business / account reference plus `storage_key`. Phase A stores synthetic text files
only. A partner sees documents attached to its own accounts and nothing else.

## Phase B (B1-B5)

| table | purpose |
|---|---|
| `agreements`, `agreement_versions` | per-business agreement versions, envelope id, sent/signed/verified status |
| `vault_documents` | identity, tax and bank files with ciphertext, IV and tag (key from `VAULT_KEY`) |
| `processor_sources`, `processor_capabilities` | one row per processor, entitlement `unknown` until confirmed, capability per data type |
| `migration_batches`, `migration_rows` | incoming book, match to an existing account before creating one |
| `support_cases`, `support_case_events` | routed cases, accountable owner, response target, checklist |
| `disputes` | case number, amount, evidence deadline with its source timezone, submission receipt, outcome |
| `terminals`, `terminal_events` | serial, model, status, install/move/return history |
| `audit_log` | every mutation with actor, role, before/after, IP |

## Phase C (C1-C10)

| table | purpose |
|---|---|
| `statement_reviews` | C1 quoted vs charged markup, variance, flagged |
| `schedule_audits`, `schedule_audit_recoveries` | C2 rate difference, affected share, realised vs disputed recovery |
| `feed_incidents`, `feed_incident_accounts` | C3 one incident per processor-month covering the quiet accounts |
| `owner_action_dismissals` | C9 hidden reminders, keyed by action key; never changes the underlying record |
| `reply_drafts` | C4 draft, approved, discarded; there is no sent state |
| `change_simulations` | C7 params, per-month result, accepted with an effective date |
| `service_costs`, `merchant_exits` | C8 cost by location and kind, exits by reason and outcome |
| `continuity_plans`, `continuity_rehearsals` | C10 standby contact, manual fallback, steps, rehearsals |
| `acquisition_deals`, `acquisition_accounts` | C5 anonymised portfolio, verified accounts, merge state |
| `portal_links`, `portal_events` | C6 token, kind, scopes, expiry, revocation, every visit |

Money stays integer cents everywhere, including C1/C2/C7/C8 and the portfolio figures.

## Reversals and overpayments

- A negative residual line is a reversal (chargeback, fee reversal, clawback). It is accepted when the
  row says why (any of `kind`, `reason`, `type`, `code`, `description`, `memo`, `adjustment_reason`,
  `note`) or when its line id matches a line already held; it is stored with `kind = 'adjustment'` and
  the reason in `residual_lines.reason`. A negative with nothing to attach it to is queued as an
  `UNREFERENCED_ADJUSTMENT` exception, with the file's columns listed in the note, and is not posted.
- An applied deposit above the month total raises an `OVERPAYMENT` hold for the excess. It appears on
  the deposits screen and in the owner's list, and it does not block payout release.

## Processor integration (migration 010)

- `provider_configs` - one row per processor. `processor_name` is the name its rows carry in the ledger.
  `base_url`, `auth_scheme`, `auth_field`, `pagination`, `rate_limit`, `endpoints` and `field_map` are
  NULL/empty until the provider's documentation arrives, which is what keeps the API transport switched
  off. The credential is stored encrypted (`credential_iv`, `credential_tag`, `credential_ciphertext`)
  with `VAULT_KEY`; only the field names (`credential_fields`) are readable. `last_test_*` holds the
  most recent Test connection result.
- `sync_runs` - one row per sync attempt: provider, transport, data type, status
  (`running`/`ok`/`partial`/`failed`/`not_configured`), start and end, rows fetched/accepted/rejected,
  the rejection reason, the import batch it produced, and who triggered it.

## Column mapping and feed posting (migration 011)

- `column_mappings` - one row per provider, kind and version. `mapping` maps our field to the file's
  header, `headers` records the header row it was built against. Versions only increase.
  `import_batches.mapping_id` records the version an import used, so an old file reads back the same way.
- `settled_volume` - one row per processor, MID and batch reference: gross, refunds, net, transaction
  count and settlement date. Unique on (processor, mid, batch_reference), which is what makes a replay
  a no-op.
- `provider_configs.sftp` - host, port, username, directory and file types. The password or key stays in
  the encrypted credential. `provider_configs.amount_units` records the money unit per feed where the
  provider does not state one.
