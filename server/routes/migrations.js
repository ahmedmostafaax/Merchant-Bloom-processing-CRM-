import express from 'express';
import { many, one } from '../db.js';
import { HttpError, requireAuth, requireCapability, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { can } from '../rbac.js';
import { stageTracker, validateRun, shadowClose, commitRun, rollbackRun } from '../domain/migration.js';

const router = express.Router();
const ownerOnly = (u) => u.role === 'OWNER';

router.get('/', requireAuth, requireCapability(can.importFiles, 'Only staff can see migration runs'), wrap(async (_req, res) => {
  const runs = await many(
    `select r.*, u.email as created_by_email,
            (select count(*)::int from shadow_closes s where s.run_id = r.id) as shadow_closes
       from migration_runs r left join users u on u.id = r.created_by
      order by r.created_at desc limit 100`,
  );
  res.json({ runs });
}));

router.get('/:id', requireAuth, requireCapability(can.importFiles, 'Only staff can see migration runs'), wrap(async (req, res) => {
  const run = await one('select * from migration_runs where id = $1', [req.params.id]);
  if (!run) throw new HttpError(404, 'Migration run not found');
  const rows = await many(
    `select row_no, normalized, match_status, message, matched_account_id, created_account_id
       from migration_rows where run_id = $1 order by row_no`, [req.params.id],
  );
  const closes = await many('select * from shadow_closes where run_id = $1 order by created_at', [req.params.id]);
  res.json({ run, rows, shadow_closes: closes });
}));

router.post('/', requireAuth, requireCapability(can.importFiles, 'Only staff can stage a tracker copy'), wrap(async (req, res) => {
  const { processor, filename, csv } = req.body || {};
  if (!processor || !filename || !csv) throw new HttpError(400, 'processor, filename and csv are required');
  const result = await stageTracker(req.user, { processor, filename, csv });
  await logAudit(req, 'migration.staged', 'migration_run', result.run.id, { note: `${filename}: ${JSON.stringify(result.totals)}` });
  res.status(201).json(result);
}));

router.post('/:id/validate', requireAuth, requireCapability(can.importFiles, 'Only staff can validate a run'), wrap(async (req, res) => {
  const result = await validateRun(req.params.id);
  await logAudit(req, 'migration.validated', 'migration_run', req.params.id, { after: result.totals });
  res.json(result);
}));

router.post('/:id/shadow-close', requireAuth, requireCapability(can.importFiles, 'Only staff can record a shadow close'), wrap(async (req, res) => {
  const result = await shadowClose(req.user, req.params.id, {
    month: req.body?.month, sourceTotalUsd: req.body?.source_total_usd, note: req.body?.note,
  });
  await logAudit(req, 'migration.shadow_close', 'migration_run', req.params.id, { after: result.shadow_close });
  res.status(201).json(result);
}));

router.post('/:id/commit', requireAuth, requireCapability(ownerOnly, 'Only the owner can replace the tracker'), wrap(async (req, res) => {
  const result = await commitRun(req.user, req.params.id);
  await logAudit(req, 'migration.committed', 'migration_run', req.params.id, { after: result.run, note: `${result.created} accounts created` });
  res.json(result);
}));

router.post('/:id/rollback', requireAuth, requireCapability(ownerOnly, 'Only the owner can roll back a migration'), wrap(async (req, res) => {
  const result = await rollbackRun(req.user, req.params.id);
  await logAudit(req, 'migration.rolled_back', 'migration_run', req.params.id, { after: result.run, note: `${result.removed} accounts removed` });
  res.json(result);
}));

export default router;
