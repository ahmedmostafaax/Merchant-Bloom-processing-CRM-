# Runbook

Operational procedure for the pilot. Everything here is doable by one person with the credentials in
the client's password manager.

## Health and monitoring

| what | how | expected |
|---|---|---|
| Service alive | `GET /healthz` | `{"ok":true}` |
| Full status (owner only) | `GET /api/ops/status` in the app, or the same endpoint with the owner cookie | `db_ok: true`, counts, warnings, last backup marker |
| Logs | Render dashboard > service > Logs | 5xx lines are logged with the request path |
| Last import | `ops/status` > `counts.last_import_at` | a file within the last 35 days, otherwise a warning appears |

`/api/ops/status` raises a warning for: database unreachable, open holds, unresolved exceptions, no
import in 35 days, and a missing `VAULT_KEY`.

## Recovery targets

- **RTO 4 hours** - time to have the app serving again after a host or database failure: restore the
  dump into a new database, point `DATABASE_URL` at it, redeploy. Both steps are in
  `DEPLOYMENT.md` and `BACKUP-RESTORE.md`.
- **RPO 24 hours** - a nightly logical dump, so at most one day of imports can be lost and re-imported
  from the processor file.

## Backup schedule

1. Nightly at 02:00: `pg_dump --format=custom` to storage outside the app account (14 daily, 6 monthly).
2. Weekly: open the app, `ops/status`, record a `backup` check (`POST /api/ops/checks {"kind":"backup"}`)
   so the status page shows the last verified backup.
3. Quarterly: run the restore drill in `BACKUP-RESTORE.md` against a scratch database and compare the
   row counts listed there.

## Incident procedure

1. **Notice** - a warning on `ops/status`, a user report, or a failed health check.
2. **Contain** - if data is wrong, stop the flow that writes it: do not import, do not publish pay
   orders, do not release payouts. Existing data is safe; nothing is edited in place.
3. **Diagnose** - check `ops/status`, then the audit log (`/audit`) for the last actions on the affected
   entity, then the import batch rows.
4. **Recover** - restore from the last dump if data is corrupted; otherwise fix forward with a
   correction (A4), which keeps the original row and posts a linked adjustment.
5. **Communicate** - one line to the affected merchant with what happened and what is next; no
   speculation about cause.
6. **Record** - write what happened, the window, and the fix in the ops check list.

## Separation from cash advance

This system tracks processing relationships, residuals, deposits and payouts. It holds **no** cash
advance, loan, funding or underwriting data, and it makes no credit decisions. Do not add merchant
funding data to it without a separate review.

## Vendor access

- No standing vendor access. A developer gets a named account, with MFA, for a named task.
- Access is revoked at the end of the task: `Users & access` > Revoke (kills the session immediately),
  then remove the repository collaborator and the host team member.
- The full handover checklist is in `SECURITY.md`.

## Subscriptions to keep track of

Record every paid service in `PUT /api/ops/subscriptions` (name, purpose, cost, renewal) and review it
monthly. The pilot itself needs only: hosting (Render free tier), managed Postgres (Neon free tier), and
optionally an e-signature provider and a domain.

## Exit path to an independent maintainer

1. Transfer the repository and the host/database projects to the client's accounts (`SECURITY.md`).
2. Rotate `SESSION_SECRET`, `VAULT_KEY`, `DATABASE_URL` and every user password.
3. Hand over: this repository, `docs/`, the latest dump, and the subscription list from `ops/status`.
4. The new maintainer proves the handover by deploying a trivial change and running `npm test` on a
   clean machine; both are documented in `README.md` and `DEPLOYMENT.md`.

## Phase C operations

- **A processor feed goes quiet.** Open Audits & automation, run the feed check for that processor and
  month. `feed_silent` means the file never arrived: re-request it and import again. `incident` means one
  incident covering every quiet account, which is worked as one ticket. `attrition` lists the few quiet
  MIDs to follow up individually. Close the incident with a note when the feed is backfilled.
- **A statement is charged above the quote.** Record it under statement review; the variance is the
  amount to claim. Use the schedule audit for a rate difference, record the recovery as realised only
  when the credit lands, and leave a disputed one open so it still shows in the morning list.
- **A merchant wants their numbers.** Create a merchant portal link (statements, and documents if they
  need them), send them `/portal/<token>`, and revoke it when they are done. Every visit is recorded
  against the link.
- **A processor relationship is at risk.** Save a continuity plan with a standby contact, the manual
  fallback and the steps, rehearse it once, and log the rehearsal. Planning shows which feeds still have
  no plan and which plans were never rehearsed.
- **A rule change is being negotiated.** Simulate it first; the months table shows what it is worth.
  Accepting only records the decision and the effective date. Nothing already booked moves.
- **A reply is needed.** Draft it from the support case, read it, copy it out and send it yourself. The
  CRM has no send path, by design.

## Break-glass and holds

- **A user lost their authenticator.** An owner signs in and uses Users & access > reset MFA
  (`POST /api/users/:id/mfa-reset`). That clears the secret, turns MFA off for that account and signs
  their sessions out; they enrol again after signing in with their password. The action is audited as
  `user.mfa_reset`.
- **The only owner lost their authenticator.** There is no self-service door on purpose. With server
  access, run `node scripts/mfa-reset.js owner@example.com` against the database, then sign in and
  enrol again. Keep two owner accounts if the book cannot wait for server access.
- **A deposit is larger than the month.** Applying it raises an `OVERPAYMENT` hold for the excess. That
  hold has no partner, so it blocks every payout release for that month until an owner verifies it or
  the excess is corrected. This is deliberate: money that does not match the month is seen before
  anyone is paid.
- **Signing out** ends every session for that account, on every device.

## Deployment notes that surprise people

- Mutating API calls must be `application/json`. A signature provider that posts urlencoded will get
  **415**: check the provider's callback format before connecting it, and if it cannot send JSON, put a
  small adapter in front of `/api/agreements/webhook/<provider>`.
- Behind a proxy, set `TRUSTED_PROXIES` (comma-separated CIDRs) if the platform's proxy is not on a
  private range. The real client address is the left-most untrusted hop, and it is what the rate
  limits and the audit log use.
- Set `PUBLIC_ORIGIN` to the deployed URL (for example `https://merchant-bloom.onrender.com`). The
  cross-origin check compares against it, so a proxy that rewrites the `Host` header cannot lock
  everyone out.

- **A processor sends a chargeback in the residual file.** Negative lines are accepted when they carry a
  reason (any kind/reason/type/code/description column) or match a line already held. A negative with
  neither appears in the exception queue as `UNREFERENCED_ADJUSTMENT` with the file's columns listed, so
  you can see what the processor actually sent and decide whether to ask for a reference.
- **A deposit is larger than the month.** Applying it raises an `OVERPAYMENT` hold for the excess. It
  shows on Deposits & payout and in the owner's Today list, and it does not stop anyone being paid.
  Verify or clear it once the excess is explained or refunded.

## Decision: reversals post without owner approval (condition attached)

A negative line with a reason posts immediately as an adjustment; a positive revision waits for owner
approval through the correction path. Both are visible on the pay order line with the reason the
processor sent. The reasoning and the exact condition are in `docs/SECURITY.md` under the same heading:
**once there is more than one editor, reversals move onto the correction approval path as well.** Until
then this stays as it is. Nothing in the code needs to change to apply the condition later - it is the
same approval path, extended to negative lines.

## Verify the backup path on the target host before trusting it

The backup script prints a `Preflight:` line naming the client version, the server version and the
branch it will take. Read it on the host before the first backup; a version mismatch changes the format
and the restore steps.

- **`.dump` branch** (`pg_dump` custom format, `pg_restore`): chosen when the client tools are at least
  the server's major version. This is the normal case on Render and Neon. It is the branch a current
  host uses and the one that has been written but **not exercised on this machine**, because the local
  client is 14 and the server is 19. Run the drill once on the host before relying on it.
- **`.sql` branch** (data-only `psql \\copy` archive): chosen when the client is older than the server,
  which is the case here. Restore rebuilds the schema from the migrations, then loads every table.

Two things that stop a restore on a managed instance, both worth checking on the host first:

- **`CREATE SCHEMA public`.** Restore drops and recreates the public schema, so the restoring role must
  own the database (or be a superuser). On Postgres 15 and later a plain role gets
  `permission denied for schema public`. Fix: make the role the database owner
  (`ALTER DATABASE merchant_bloom OWNER TO the_role`) or restore as the provider's owner role.
- **`session_replication_role = replica`.** The data-only path sets it so foreign keys do not fight the
  load order. It needs an elevated role: superuser on a self-hosted Postgres, the provider's equivalent
  (for example `rds_superuser`) on a managed one. Without it the load stops with `permission denied to
  set parameter`. The alternative on a role without those rights is a maintenance-window restore that
  loads tables parents-first with foreign keys left on; ask before the day you need it.

Record in the handoff notes which branch the host took and the date of the drill.
