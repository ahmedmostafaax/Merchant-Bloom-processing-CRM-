import express from 'express';
import { many, one } from '../db.js';
import { HttpError, requireAuth, requireCapability, wrap } from '../http.js';
import { logAudit } from '../audit.js';

const router = express.Router();
const ownerOnly = (u) => u.role === 'OWNER';

/** Operational snapshot: what the owner needs to see that the system is alive and current. */
router.get('/status', requireAuth, requireCapability(ownerOnly, 'Only the owner can see operations status'), wrap(async (_req, res) => {
  let dbOk = true;
  let dbError = null;
  try { await one('select 1 as ok'); } catch (err) { dbOk = false; dbError = err.message; }

  const counts = dbOk ? await one(
    `select
       (select count(*)::int from users where status = 'active') as active_users,
       (select count(*)::int from processing_accounts) as accounts,
       (select count(*)::int from exceptions where status = 'open' and type <> 'HOUSE_ACCOUNT') as open_exceptions,
       (select count(*)::int from holds where status = 'open') as open_holds,
       (select count(*)::int from support_cases where status = 'open') as open_cases,
       (select count(*)::int from disputes where outcome = 'pending') as open_disputes,
       (select max(created_at) from import_batches where status = 'posted') as last_import_at,
       (select max(released_at) from payouts) as last_payout_at,
       (select max(at) from audit_log) as last_audit_at`,
  ) : null;

  const backup = dbOk ? await one(`select value, updated_at from app_settings where key = 'last_backup_at'`) : null;
  const subscriptions = dbOk ? await one(`select value from app_settings where key = 'subscriptions'`) : null;
  const checks = dbOk ? await many('select kind, at, ok, detail from ops_checks order by at desc limit 10') : [];

  const warnings = [];
  if (!dbOk) warnings.push(`Database unreachable: ${dbError}`);
  if (counts) {
    if (counts.open_holds > 0) warnings.push(`${counts.open_holds} hold(s) open: a payout is blocked until they clear`);
    if (counts.open_exceptions > 0) warnings.push(`${counts.open_exceptions} unresolved exception(s) in the queue`);
    const lastImport = counts.last_import_at ? new Date(counts.last_import_at).getTime() : 0;
    if (!lastImport) warnings.push('No file has been imported yet');
    else if (Date.now() - lastImport > 35 * 86400000) warnings.push('No file imported in the last 35 days');
  }
  if (!process.env.VAULT_KEY) warnings.push('VAULT_KEY is not set: the protected document vault cannot store files');

  res.json({
    ok: dbOk && warnings.length === 0,
    db_ok: dbOk,
    uptime_seconds: Math.round(process.uptime()),
    node: process.version,
    environment: process.env.NODE_ENV || 'development',
    last_backup_at: backup ? backup.value : null,
    subscriptions: subscriptions ? subscriptions.value : [],
    counts,
    checks,
    warnings,
    recovery_targets: { rto_hours: 4, rpo_hours: 24, source: 'docs/RUNBOOK.md' },
  });
}));

router.post('/checks', requireAuth, requireCapability(ownerOnly, 'Only the owner can record a check'), wrap(async (req, res) => {
  const kind = String(req.body?.kind || '').trim();
  if (!kind) throw new HttpError(400, 'kind is required');
  const ok = req.body?.ok !== false;
  const row = await one(
    `insert into ops_checks (kind, ok, detail) values ($1,$2,$3) returning *`,
    [kind, ok, req.body?.detail || null],
  );
  if (kind === 'backup') {
    await one(
      `insert into app_settings (key, value) values ('last_backup_at', $1::jsonb)
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [JSON.stringify(new Date().toISOString())],
    );
  }
  await logAudit(req, 'ops.check', 'ops_check', String(row.id), { note: `${kind}: ${ok ? 'ok' : 'failed'}` });
  res.status(201).json({ check: row });
}));

router.get('/subscriptions', requireAuth, requireCapability(ownerOnly, 'Only the owner can see subscriptions'), wrap(async (_req, res) => {
  const row = await one(`select value, updated_at from app_settings where key = 'subscriptions'`);
  res.json({ subscriptions: row ? row.value : [], updated_at: row?.updated_at || null });
}));

router.put('/subscriptions', requireAuth, requireCapability(ownerOnly, 'Only the owner can change subscriptions'), wrap(async (req, res) => {
  const list = Array.isArray(req.body?.subscriptions) ? req.body.subscriptions : null;
  if (!list) throw new HttpError(400, 'subscriptions must be a list');
  for (const item of list) {
    if (!item.name) throw new HttpError(400, 'every subscription needs a name');
  }
  const row = await one(
    `insert into app_settings (key, value) values ('subscriptions', $1::jsonb)
     on conflict (key) do update set value = excluded.value, updated_at = now() returning *`,
    [JSON.stringify(list)],
  );
  await logAudit(req, 'ops.subscriptions', 'app_setting', 'subscriptions', { note: `${list.length} entries` });
  res.json({ subscriptions: row.value });
}));

export default router;
