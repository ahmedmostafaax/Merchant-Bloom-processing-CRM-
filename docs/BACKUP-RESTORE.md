# Backup and restore

Two independent paths. Do not rely on the host's snapshots alone.

## A. Logical backup (portable, works anywhere)

```bash
# backup
pg_dump --no-owner --no-privileges --format=custom "$DATABASE_URL" > merchant-bloom-$(date +%F).dump

# restore into an empty database
createdb merchant_bloom_restore
pg_restore --no-owner --no-privileges --dbname "$DATABASE_URL_RESTORE" merchant-bloom-YYYY-MM-DD.dump
```

A `.dump` file plus this repository's `migrations/` is enough to rebuild the system on any Postgres.

## B. Provider snapshots (Neon)

Neon keeps a restore window on the project; a branch can be created from any point in that window
without touching production. Use it for "someone deleted the wrong row an hour ago" cases; use the
logical dump for everything else.

## The scripts

```bash
# Back up. Writes merchant-bloom-<UTC timestamp>.dump into ./backups (or the directory you pass).
DATABASE_URL=postgres://... ./scripts/backup.sh [output directory]

# Restore. TARGET_DATABASE_URL is required and is never guessed, so a typo cannot hit the live database.
TARGET_DATABASE_URL=postgres://... ./scripts/restore.sh backups/merchant-bloom-20260101T030000Z.dump
```

Two formats, chosen automatically by what the installed client can do:

- `.dump` - `pg_dump --format=custom`, when the client major version is at least the server's (Render,
  Neon, any current install). Restored with `pg_restore`.
- `.sql` - a data-only archive made with `psql \copy` when the client is **older** than the server, in
  which case `pg_dump` refuses with a version mismatch. Restore rebuilds the schema by running the
  migrations, then loads every table from the CSVs inside the archive.

**Preflight:** every run prints `Preflight: pg_dump X, pg_restore Y, server Z` and then which branch it
took. If the client is older than the server, it says so and takes the data-only branch; that branch
needs an elevated role on restore for `session_replication_role`. See `docs/RUNBOOK.md`, "Verify the
backup path on the target host before trusting it", for the `CREATE SCHEMA public` question too.

**Preflight:** every run prints `Preflight: pg_dump X, pg_restore Y, server Z` and then which branch it
took. If the client is older than the server it says so and takes the data-only branch; that branch needs
an elevated role on restore for `session_replication_role`. See `docs/RUNBOOK.md`, "Verify the backup path
on the target host before trusting it", for the `CREATE SCHEMA public` question too.

**Retention:** the newest `RETAIN_COUNT` backups are kept (default 14), and at least `RETAIN_MIN`
(default 3) are always kept even if `RETAIN_COUNT` is set lower. Pruning runs at the end of every
backup. Set `PG_BIN` if the client tools are not on `PATH`.

**Suggested schedule:** daily at 03:00 UTC by cron on the host, weekly off-site copy, and 6 monthly
archives kept for the pilot:

```
0 3 * * *  cd /srv/merchant-bloom && DATABASE_URL=$DATABASE_URL ./scripts/backup.sh /srv/backups >> /var/log/mb-backup.log 2>&1
```

## Restore drill (proven, and re-run every quarter)

The drill is automated in `tests/backup.test.js`, and it is the version that counts: it seeds a
database, dumps it, restores the dump into a **scratch** database, and then asserts that every table has
the same row count and that a checksum over the money tables (`residual_lines`, `pay_order_lines`,
`deposits`, `holds`, `payouts`) matches the source byte for byte. It also proves retention keeps the
newest backup and the minimum count. Run it with `npm test`; it runs on every build, not only at
handover.

The manual version, when you want to do it by hand against production:

1. Create a fresh database (a Neon branch is fine).
2. `TARGET_DATABASE_URL=<that database> ./scripts/restore.sh <newest backup>`.
3. Point a second web service (or a local `npm start`) at it with a different `DATABASE_URL`.
4. Verify with these queries - the numbers must match the live system at the time of the dump:

```sql
select count(*) from processing_accounts;
select sum(net_cents) from residual_lines where month = '2026-11';
select count(*) from exceptions where status = 'open';
select sum(amount_cents) from payouts;
select count(*) from audit_log;
```

5. Sign in with a known account and open one merchant, one pay order and one payout.
6. Record the date, who ran it, and the row counts in the handoff notes.

## What must be backed up

- The database (all of it - audit history is part of the record).
- `SESSION_SECRET` and `DATABASE_URL` in a password manager, not in the repository.
- Synthetic documents in Phase A are disposable; real documents in Phase B need their own encrypted
  storage and its own backup plan.

## Retention

Keep 14 daily dumps and 6 monthly dumps for the pilot. Store them outside the application account.

## What the drill proved, and when

- Automated: `tests/backup.test.js` - dump, restore into a scratch database, row counts and money-table
  checksum identical, retention correct. This runs in the suite, so it is re-proved on every build.
- On this machine the client is Postgres 14 and the server is 19, so the drill exercised the `.sql`
  path: data-only archive, schema from migrations, then load. The `.dump` path is the same script with
  `pg_restore` and is the path a current host uses.
