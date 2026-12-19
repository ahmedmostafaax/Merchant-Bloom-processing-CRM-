import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { freshDb, seedDemo, closePool, dbQuery } from './helpers.js';

const TEST_URL = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgres://mb@localhost:55432/mb_test';
const ADMIN_URL = process.env.ADMIN_DATABASE_URL || TEST_URL.replace(/\/[^/]+$/, '/postgres');
const SCRATCH_DB = 'mb_restore_drill';
const SCRATCH_URL = TEST_URL.replace(/\/[^/]+$/, `/${SCRATCH_DB}`);

function psql(url, sql) {
  return execFileSync('psql', ['--dbname', url, '-Atc', sql], { encoding: 'utf8' }).trim();
}

function admin(sql) {
  return execFileSync('psql', ['--dbname', ADMIN_URL, '-Atc', sql], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const MONEY_TABLES = ['residual_lines', 'pay_order_lines', 'pay_order_versions', 'deposits', 'holds', 'payouts', 'exceptions'];
const COUNT_TABLES = [...MONEY_TABLES, 'processing_accounts', 'businesses', 'users', 'partners', 'import_batches', 'audit_log'];

function rowCounts(url) {
  const out = {};
  for (const table of COUNT_TABLES) out[table] = Number(psql(url, `select count(*) from ${table}`));
  return out;
}

/** One checksum over the money tables: every row, every money column, in a stable order. */
function moneyChecksum(url) {
  return psql(url, `
    select md5(
      coalesce((select string_agg(r.id::text || ':' || r.net_cents::text, ',' order by r.id) from residual_lines r), '') || '|' ||
      coalesce((select string_agg(l.id::text || ':' || l.partner_cents::text, ',' order by l.id) from pay_order_lines l), '') || '|' ||
      coalesce((select string_agg(d.id::text || ':' || d.amount_cents::text, ',' order by d.id) from deposits d), '') || '|' ||
      coalesce((select string_agg(h.id::text || ':' || h.amount_cents::text, ',' order by h.id) from holds h), '') || '|' ||
      coalesce((select string_agg(p.id::text || ':' || p.amount_cents::text, ',' order by p.id) from payouts p), '')
    )`);
}

test('backup and restore drill', async (t) => {
  await freshDb();
  await seedDemo({ accountsCsv: false });
  const owner = (await dbQuery('select id from users where role = $1 limit 1', ['OWNER'])).rows[0].id;
  // Some money in every table the checksum covers, so a silent empty restore cannot pass.
  await dbQuery(
    `insert into import_batches (kind, processor, month, filename, content_hash, row_count, status, uploaded_by)
     values ('residuals','Alpha','2026-11','01_original.csv','hash-drill',3,'posted',$1)`,
    [owner],
  );
  const acct = (await dbQuery(
    `insert into processing_accounts (business_id, processor, mid, status)
     select id, 'Alpha', '001', 'active' from businesses limit 1 returning id`,
  )).rows[0].id;
  await dbQuery(
    `insert into residual_lines (processing_account_id, processor, mid, month, source_line_id, net_cents, created_by)
     values ($1,'Alpha','001','2026-11','D1',12345,$2), ($1,'Alpha','001','2026-11','D2',500,$2)`,
    [acct, owner],
  );
  await dbQuery(`insert into deposits (processor, month, reference, amount_cents, status) values ('Alpha','2026-11','D1',12345,'applied')`);
  await dbQuery(`insert into holds (kind, processor, month, reason, amount_cents, status) values ('SHORTFALL','Alpha','2026-11','drill',500,'open')`);
  const partner = (await dbQuery('select id from partners where code = $1', ['A'])).rows[0].id;
  await dbQuery(`insert into payouts (partner_id, month, amount_cents, idempotency_key) values ($1,'2026-11',4444,'drill:A')`, [partner]);

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-backup-'));
  t.after(() => { fs.rmSync(outDir, { recursive: true, force: true }); try { admin(`drop database if exists ${SCRATCH_DB}`); } catch { /* ignore */ } });

  const sourceCounts = rowCounts(TEST_URL);
  const sourceChecksum = moneyChecksum(TEST_URL);

  const archives = () => fs.readdirSync(outDir).filter((f) => /\.(dump|sql)$/.test(f) && f.startsWith('merchant-bloom-'));
  const listing = (file) => (file.endsWith('.dump')
    ? execFileSync('pg_restore', ['--list', path.join(outDir, file)], { encoding: 'utf8' })
    : execFileSync('tar', ['-tzf', path.join(outDir, file)], { encoding: 'utf8' }));

  await t.test('the backup script writes an archive that lists the money tables', () => {
    const out = execFileSync('bash', ['scripts/backup.sh', outDir], {
      env: { ...process.env, DATABASE_URL: TEST_URL },
      encoding: 'utf8',
    });
    assert.match(out, /Backup written/);
    const files = archives();
    assert.equal(files.length, 1);
    assert.ok(fs.statSync(path.join(outDir, files[0])).size > 0);
    assert.match(listing(files[0]), /residual_lines/, 'the archive contains the money tables');
  });

  await t.test('retention keeps the newest and never drops below the minimum', () => {
    // Four older dumps, then a fifth run with RETAIN_COUNT=2 and RETAIN_MIN=2.
    for (let i = 1; i <= 4; i += 1) {
      fs.writeFileSync(path.join(outDir, `merchant-bloom-2020010${i}T000000Z.dump`), 'x');
    }
    execFileSync('bash', ['scripts/backup.sh', outDir], {
      env: { ...process.env, DATABASE_URL: TEST_URL, RETAIN_COUNT: '2', RETAIN_MIN: '2' },
      encoding: 'utf8',
    });
    const left = archives();
    assert.equal(left.length, 2, 'only the retention count survives');
    assert.ok(left.some((f) => !f.includes('2020010')), 'the newest dump is one of them');
  });

  await t.test('the restore script brings the data back into a scratch database', async () => {
    const realDump = archives().find((f) => !f.includes('2020010'));
    try { admin(`drop database if exists ${SCRATCH_DB}`); } catch { /* did not exist */ }
    admin(`create database ${SCRATCH_DB}`);

    const out = execFileSync('bash', ['scripts/restore.sh', path.join(outDir, realDump)], {
      env: { ...process.env, TARGET_DATABASE_URL: SCRATCH_URL },
      encoding: 'utf8',
    });
    assert.match(out, /Restore complete/);

    const restoredCounts = rowCounts(SCRATCH_URL);
    assert.deepEqual(restoredCounts, sourceCounts, 'every table came back with the same row count');
    assert.equal(moneyChecksum(SCRATCH_URL), sourceChecksum, 'the money tables checksum the same');
  });

  await closePool();
});
