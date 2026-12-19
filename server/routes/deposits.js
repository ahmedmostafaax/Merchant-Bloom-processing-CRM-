import express from 'express';
import { many, one, withTx } from '../db.js';
import { requireAuth, requireCapability, HttpError, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { can } from '../rbac.js';
import { importBankFile, applyDeposit, reconciliation, verifyHold } from '../domain/deposits.js';

const router = express.Router();

// Bank deposits and reconciliations are staff-only: a partner never sees the processor's cash.
router.get('/', requireAuth, requireCapability(can.applyDeposits, 'Only the owner or an editor can see deposits'), wrap(async (req, res) => {
  const params = [];
  let filter = '';
  if (req.query.month) {
    params.push(String(req.query.month));
    filter = `where month = $${params.length}`;
  }
  const deposits = await many(
    `select id, processor, month, reference, amount_cents, status, applied_at, created_at from deposits ${filter}
      order by month desc, processor, reference`, params,
  );
  const groups = await many(
    `select distinct processor, month from residual_lines order by month desc, processor`,
  );
  const rows = [];
  for (const g of groups) {
    const rec = await withTx((tx) => reconciliation(tx, g.processor, g.month));
    rows.push({ processor: g.processor, month: g.month, ...rec });
  }
  res.json({ deposits, reconciliations: rows });
}));

router.get('/holds', requireAuth, requireCapability(can.applyDeposits, 'Only the owner or an editor can see holds'), wrap(async (_req, res) => {
  const rows = await many(
    `select h.*, u.email as verified_by_email from holds h left join users u on u.id = h.verified_by
      order by (h.status = 'open') desc, h.created_at desc limit 200`,
  );
  res.json({ holds: rows });
}));

router.post('/import', requireAuth, requireCapability(can.applyDeposits, 'Only the owner or an editor can import bank files'), wrap(async (req, res) => {
  const { filename, csv } = req.body || {};
  if (!filename || !csv) throw new HttpError(400, 'filename and csv are required');
  const result = await importBankFile(req.user, { filename, csv });
  await logAudit(req, 'deposits.imported', 'deposit', null, { note: `${filename}: ${result.rows.length} rows` });
  res.status(201).json(result);
}));

router.post('/:id/apply', requireAuth, requireCapability(can.applyDeposits, 'Only the owner or an editor can apply deposits'), wrap(async (req, res) => {
  const result = await applyDeposit(req.user, req.params.id);
  await logAudit(req, 'deposit.applied', 'deposit', req.params.id, { after: result, note: result.hold_action });
  res.json(result);
}));

router.post('/holds', requireAuth, requireCapability(can.verifyHolds, 'Only the owner can place a hold'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.reason) throw new HttpError(400, 'A reason is required for a hold');
  const row = await one(
    `insert into holds (kind, processor, month, partner_id, reason, amount_cents, status)
     values ($1,$2,$3,$4,$5,$6,'open') returning *`,
    [b.kind || 'DOCUMENT', b.processor || null, b.month || null, b.partner_id || null, b.reason, Number(b.amount_cents) || 0],
  );
  await logAudit(req, 'hold.placed', 'hold', row.id, { after: row });
  res.status(201).json({ hold: row });
}));

router.post('/holds/:id/verify', requireAuth, requireCapability(can.verifyHolds, 'Only the owner can verify a document hold'), wrap(async (req, res) => {
  const result = await verifyHold(req.user, req.params.id);
  await logAudit(req, 'hold.verified', 'hold', req.params.id, { after: result.hold });
  res.json(result);
}));

export default router;
