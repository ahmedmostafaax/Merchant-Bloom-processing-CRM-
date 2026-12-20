# Merchant Bloom processing CRM

A CRM and commission ledger for a merchant-services book: it keeps the merchants, MIDs, partner
assignments and processor residuals in one place, pays partners from the numbers it can defend, and
queues anything it cannot defend instead of guessing. It is built for a small payments office (an owner,
an editor, partner/ISO logins) that runs on spreadsheets today and needs an auditable month-end.

## Status and scope

**This is a pilot on synthetic data, not a production system.** Nothing in it moves real money, and the
repository contains no real merchant, cardholder, identity or bank data. Payout release is simulated;
signature capture has a documented manual fallback when no e-signature account exists; email sending is
deliberately absent.

What is built and tested:

- **Phase A** - merchant structure, lead pipeline, role isolation, staged imports and corrections,
  exception queue, pay orders, deposits/holds/payouts, handoff material.
- **Phase B** - signing and the encrypted document vault, processor mapping and migration, support,
  disputes and equipment, owner dashboards and a CPA export, security and monitoring.
- **Phase C** - statement review, schedule audit, feed incidents, reply drafts, acquisition workspace,
  merchant and partner portals, change simulation, service cost and churn, the daily owner list,
  reversals and continuity planning.
- **Processor integration** - documented PayArc feeds, a real SFTP transport for Netevia's daily files, a
  Luqra statements feed, encrypted provider credentials, sync runs with replay safety, and a column
  mapping screen so any provider's export can be imported without a code change.

Deliberately **not** built yet, and marked as such in the product: real payment execution, real
e-signature capture without a provider account, outbound email, object storage for real documents, and
the processor feeds whose credentials or endpoints the client has not supplied. `docs/PROCESSOR-INTEGRATION.md`
states per provider and per data type what is wired and what is blocked.

## Features

**Merchant structure.** Legal owners, businesses, locations, contacts, processing accounts (processor and
MID, stored as text so leading zeros survive), terminals, and partner assignments with effective dates.
Every assignment change is versioned, so a month is always paid on the terms that were in force then.

**Lead pipeline.** Qualification through documentation, submission, approval, installation, first settled
sale and first matched residual, with a reason recorded on every move.

**Role isolation.** Server-side scoping on every list, search, direct URL, API route, export and document
preview. Partners see their own accounts and their own pay orders; a referral login sees a narrow field
set; the owner sees everything. Access revocation bumps a session epoch, so a revoked user is out on the
next request, not the next sign-in.

**Staged imports and corrections.** Every file is a versioned batch with its content hash; a reordered or
repeated copy adds nothing. Source line ids are preserved, a changed amount becomes a correction that
waits for owner approval and then posts as a linked adjustment, and money is integer cents throughout.
A month with a released payout is locked: imports, corrections, back-dated assignment changes, pay-order
rebuilds and republishes into it are refused.

**Column mapping.** A provider file with unfamiliar headers is inspected, mapped to our fields, saved per
provider as a new version and reused next time. An import records the mapping version it used, so an old
file reads back exactly as it was read then.

**Exception queue.** Missing assignment, zero split, invalid split, unknown account, unreferenced
reversals and house-account lines are queued with an owner, an amount and the reason. Each held reversal
gets its own entry; nothing held disappears. The unresolved figure counts money owed (never negative) and
counts reversals separately, and the exception list, dashboard, residual summary, reports and the owner's
morning list all agree on it.

**Pay orders.** Versioned commission orders with ordered tiers (percent of gross, percent of the remaining
balance), prior versions superseded but kept with their effective window. Terms come from the assignment
in force during the month being paid, prorated by days. Lines carry the kind and the reason the processor
gave, so a payout can be explained line by line.

**Deposits and holds.** Deposits reconcile against the month's residual; a shortfall raises a hold that
clears when the gap closes; a document hold needs explicit owner verification; an overpayment raises a
hold that is surfaced but does not stop another partner being paid. Payout release is simulated and
idempotent.

**Signing and vault.** Agreement versions per business with an envelope record and a manual fallback,
a signature webhook with its own shared secret, and identity/tax/bank files encrypted at rest with
`VAULT_KEY`, preview gated by role and every view audited.

**Support and disputes.** Routed support cases with an accountable owner, a response target and a
checklist; chargeback cases with evidence deadlines and the money at risk; terminal inventory with
install, move, return and replacement events.

**Dashboards and exports.** Owner dashboard separating earned, held, approved, paid and reversed; funds
due versus received per processor and month; volume drill-down to the source row; a CPA-oriented export
that carries no tax ids.

**Processors.** PayArc wired across all six documented data types (boarding, status, settled volume,
deposits, chargebacks, residuals), Netevia wired for boarding and status over REST plus its daily SFTP
exports, Luqra wired for its documented statements. Each adapter declares a capability matrix as data, so
the screen shows what is documented, what posts into the ledger, and exactly what is missing before an API
transport can be switched on.

## Architecture

One Node process serves the API and the built web app.

```
server/
  routes/       Express routers, one per area; no SQL beyond the queries they own
  domain/       business logic: imports, pay orders, deposits, periods, mapping, processors/
  lib/          csv, money, client-ip, small shared helpers
  db.js         one pg pool, transaction helper
  auth.js       scrypt passwords, HS256 sessions, TOTP
  rbac.js       the single place row-level scoping is defined
  app.js        middleware: same-origin JSON, security headers, rate limits, error mapping
web/            Next.js App Router UI (client components calling the API)
migrations/     ordered SQL, tracked in schema_migrations
seeds/          six synthetic acceptance files (00_accounts … 05_bank)
synthetic-documents/  text files used by the document preview check
tests/          node:test suites against a real Postgres
scripts/        migrate, seed, pg (local cluster), backup, restore, rotate-vault-key, mfa-reset
docs/           schema, deployment, backup/restore, security, runbook, acceptance, processor integration
```

## Tech stack

- Node.js 22 (ES modules), Express 4
- PostgreSQL (14 or later; the test harness runs an embedded 19.0 server)
- Next.js 15.5 with React 19 for the UI
- `pg` for the database, `ssh2-sftp-client` for SFTP, `fast-xml-parser` for XML exports
- `node:test` for the test suite, ESLint (`eslint-config-next`) and TypeScript checking enforced in the build
- No ORM: SQL is written by hand and reviewed in migrations

## Running it locally

Prerequisites: Node.js 22+, a PostgreSQL 14+ server you can create databases on, and `git`.

```bash
git clone <repository-url> merchant-bloom-crm
cd merchant-bloom-crm
npm install
cp .env.example .env          # then fill in the values below
npm run pg                    # optional: start a local cluster on port 55432
npm run migrate
npm run seed -- --reset       # demo data, synthetic only
npm run build
npm start                     # http://localhost:3000
```

For UI work, `npm run dev` runs the API and a Next dev server together. Like `npm start`, it applies
the migrations before it listens, so a dev server never runs against a stale schema.

Seeded demo accounts all use `SEED_PASSWORD` from the environment. There is no default: `npm run seed`
refuses to run without one, and refuses to run against a production database at all unless
`SEED_ALLOW_IN_PRODUCTION=true` is set deliberately (the synthetic demo deployment is the only case):

| email | role | scope |
|---|---|---|
| owner@merchantbloom.test | OWNER | everything, users, approvals, payout release |
| editor@merchantbloom.test | EDITOR | enter data, import, apply deposits; no users, no approvals, no payout |
| iso.a@merchantbloom.test | ISO | read-only, partner A's accounts only |
| iso.b@merchantbloom.test | ISO | read-only, partner B's accounts only |
| referral@merchantbloom.test | REFERRAL | read-only, narrow field set, no documents or raw export |

Run the tests with `npm test`. They need a database they may drop and recreate: set
`TEST_DATABASE_URL` (default `postgres://mb@localhost:55432/mb_test`).

## Configuration

| variable | what it does | production |
|---|---|---|
| `DATABASE_URL` | Postgres connection string | required |
| `SESSION_SECRET` | signs session cookies; rotating it signs everyone out | required, 32+ bytes of entropy |
| `VAULT_KEY` | base64 of exactly 32 bytes; encrypts identity, tax and bank files | required |
| `SIGNATURE_WEBHOOK_SECRET` | shared secret the e-signature callback must send | optional; required if a signature provider posts back |
| `NODE_ENV` | `production` turns on the strict config checks | required: `npm start` refuses to boot without it |
| `PORT` | port to listen on | optional (default 3000) |
| `PUBLIC_ORIGIN` | the deployed origin, used by the cross-origin check | required behind a proxy or custom domain |
| `TRUSTED_PROXIES` | comma-separated CIDRs of proxies whose `X-Forwarded-For` is trusted | optional |
| `DOC_ROOT` | directory the document preview reads | optional (default `./synthetic-documents`) |
| `SEED_PASSWORD` | password given to seeded demo users | required by the seed, no default |
| `PGSSL` | set to `off` to disable TLS to Postgres | local clusters only |
| `PGSSL_CA_BASE64` | the database CA certificate, base64 of the PEM | only when the provider signs with its own authority |
| `PGSSL_CA` | path to the database CA certificate (PEM) | alternative to `PGSSL_CA_BASE64` |
| `PGPOOL_MAX` | connection pool size | optional (default 5) |

Generate the secrets with `openssl rand -base64 48` (session), `openssl rand -hex 32` (webhook) and
`openssl rand -base64 32` (vault). `docs/SECURITY.md` covers rotation, including `scripts/rotate-vault-key.js`.

### Database TLS

In production the connection to Postgres is verified: an unsigned certificate, an expired one or one
issued for another hostname fails the connection instead of being accepted. Node's bundled root store
covers the public authorities that Neon, Render and RDS use, so the common case needs no extra
configuration. A provider that signs with its own authority needs that certificate in
`PGSSL_CA_BASE64` (base64 of the PEM) or `PGSSL_CA` (a path).

Check a connection string before a deployment uses it:

```bash
NODE_ENV=production DATABASE_URL='postgres://...' node scripts/check-db-tls.js
```

It connects exactly the way the server will and reports whether the connection was encrypted, whether
the certificate was verified, and what to set when it was not. The pool's own `ssl` option wins over
`sslmode` in the URL, so the mode is decided in one place (`server/lib/pg-tls.js`).

## Security

- **Authentication**: scrypt password hashes, HS256 session cookies, optional TOTP per user, login
  throttling (ten failures in fifteen minutes blocks that email for fifteen minutes), and a session
  epoch that invalidates cookies on revocation.
- **Isolation**: every query that returns merchant data is scoped in one place (`server/rbac.js`);
  direct URLs, exports and document previews are scoped the same way, and tests assert 401/403/404
  rather than trusting the UI.
- **Audit**: `audit_log` is append-only and records actor, action, entity, before/after, IP and note for
  every mutation that matters. Provider credentials are never written to it, only the field names.
- **Keys**: `SESSION_SECRET` and `VAULT_KEY` are validated at boot in production; the vault key must be
  base64 of exactly 32 bytes. `.env` is git-ignored, and a test fails the build if a tracked file ever
  contains a value shaped like a generated secret.
- **Deliberate decisions**: signing out ends every session for that account on every device; a reversal
  that carries a reason posts without owner approval while a positive revision waits for one, and that
  changes to the approval path once there is more than one editor (`docs/SECURITY.md`,
  `docs/RUNBOOK.md`).
- **Request shape**: mutating API calls must be `application/json` and same-origin, so a cross-site form
  cannot drive the app.

## Backup and restore

`scripts/backup.sh` writes a timestamped backup with a retention policy; `scripts/restore.sh` restores
one into a database you name explicitly. Both are documented in `docs/BACKUP-RESTORE.md`, and a restore
drill runs in the test suite: it dumps a seeded database, restores it into a scratch database and asserts
row counts plus a checksum over the money tables.

**Stated plainly:** on the machine this build was developed on, the client tools are Postgres 14 while the
server is 19, so `pg_dump` refuses and the script takes its data-only `psql \copy` branch. The
`pg_restore` branch is written but has not been exercised on that host. Run the drill once on the target
host before relying on it, and check the two things that stop a managed restore: `CREATE SCHEMA public`
needs the role to own the database on Postgres 15+, and the data-only path needs an elevated role for
`session_replication_role`. `docs/RUNBOOK.md` has the steps.

## Processor integrations

| | PayArc | WOW / Netevia | Luqra |
|---|---|---|---|
| Boarding | Wired from public documentation | Wired from public documentation (staging host) | Not built: the application API publishes no base URL |
| Status | Wired | Wired | Not documented |
| Settled volume | Wired, posts into `settled_volume` | SFTP file only; transport built, needs the client's host and credentials | Wired for monthly statement totals |
| Deposits | Wired, lands unapplied for the owner | SFTP file only, same condition | Not documented |
| Chargebacks | Wired, lands as disputes | SFTP file only, same condition | Not documented |
| Residuals | Wired, posts into the ledger | Not published by the provider | Not published by the provider |
| IP allowlisting | Not publicly documented | Not publicly documented | Not publicly documented |

Blocked on the client, not on code: PayArc needs a Partner/Agent sandbox and token (sandboxes are issued
by PayArc Support, not self-serve) plus the real rate-limit numbers, which PayArc publishes as unrendered
placeholders; Netevia needs its production base URL, Basic-auth credentials and SFTP details; Luqra needs
an organization API key and originator ids, and a base URL for its application API. No endpoint, header or
field name in the adapters was invented: each one cites the provider page it came from, and anything
unverified reports a missing list instead of a guess. Full detail in `docs/PROCESSOR-INTEGRATION.md`.

## Testing

188 tests, run with `npm test` against a real PostgreSQL database (the harness starts an embedded server
if you use `npm run pg`). They are grouped by area:

| suite | covers |
|---|---|
| `acceptance`, `proration`, `terms`, `controls` | the six synthetic files, expected money, proration, the month lock |
| `isolation`, `security`, `security2`, `secrets` | role scoping, revocation, MFA, headers, secret leakage |
| `imports`-side suites: `mapping`, `queue`, `adjustments`, `figures` | column mapping and versions, the exception queue, reversals, the four figures agreeing |
| `payorder`-side: `terms`, `adjustments`, `controls` | tiers, corrections, holds, payout release |
| `signing`, `migration`, `support`, `reports`, `audits`, `phasec`, `planning`, `costs`, `portfolio`, `portals` | Phases B and C |
| `processors`, `posting`, `sftp`, `backup` | documented feeds, posting targets, the SFTP transport with an injected client, the restore drill |

Nothing in the suite reaches the network: the HTTP client and the SFTP client are injected, and fixtures
stand in for provider responses.

## Limitations and known gaps

- Pilot only: no real payment execution, no outbound email, no real object storage, and the seeded data is
  synthetic.
- The `pg_restore` backup branch has not been exercised on the build host (see above).
- Processor API transports are wired to documented endpoints but have never been called against a live
  provider: no sandbox credentials exist yet. Expect field-level adjustments once a sandbox responds,
  which is what the mapping screen and the configurable field map are for.
- Money units in two PayArc feeds are not stated by the provider; the adapters default to dollars for
  batch reports and cents for deposits and disputes, both configurable, and both flagged in the docs.
- Netevia's Transactions export does not name a merchant MID in the batch record; those rows are rejected
  with a reason until the merchant key is confirmed with Netevia.
- Luqra cannot serve a portfolio view from public documentation: only statements are wired.
- MFA, audit retention and the incident procedure are documented for a pilot; a production rollout still
  needs the client's own policy on retention, access review and key custody.

## Licence and ownership

The application code in this repository was written for this project and is delivered to the client as
custom work. Third-party components (Node.js, Express, Next.js, React, PostgreSQL client libraries,
`ssh2-sftp-client`, `fast-xml-parser`, ESLint and their transitive dependencies) remain under their own
licences and are used, not owned, by this project. No licence file is included here; the terms of the
engagement govern the custom code.
