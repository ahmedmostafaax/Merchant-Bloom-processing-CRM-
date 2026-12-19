import express from 'express';
import { many, one, withTx } from '../db.js';
import { requireAuth, requireCapability, HttpError, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { can } from '../rbac.js';
import { assertMonthsOpen } from '../domain/periods.js';

const router = express.Router();

router.get('/', requireAuth, requireCapability(can.importFiles, 'Only the owner or an editor can review corrections'), wrap(async (_req, res) => {
  const rows = await many(
    `select c.id, c.status, c.old_cents, c.new_cents, c.requested_at, c.decided_at, c.note, c.residual_line_id,
            r.month, r.processor, r.mid, r.source_line_id,
            req.email as requested_by, dec.email as decided_by
       from corrections c
       join residual_lines r on r.id = c.residual_line_id
       left join users req on req.id = c.requested_by
       left join users dec on dec.id = c.decided_by
      order by (c.status = 'pending') desc, c.requested_at desc limit 200`,
  );
  res.json({ corrections: rows });
}));

// Approving a correction never edits the original row: it posts a linked adjustment.
router.post('/:id/approve', requireAuth, requireCapability(can.approveCorrections, 'Only the owner can approve corrections'), wrap(async (req, res) => {
  const result = await withTx(async (tx) => {
    const cur = await tx.query('select * from corrections where id = $1 for update', [req.params.id]);
    const corr = cur.rows[0];
    if (!corr) throw new HttpError(404, 'Correction not found');
    if (corr.status !== 'pending') throw new HttpError(400, `Correction is already ${corr.status}`);

    const line = await tx.query('select * from residual_lines where id = $1', [corr.residual_line_id]);
    const original = line.rows[0];
    await assertMonthsOpen([original.month], tx);
    const delta = Number(corr.new_cents) - Number(corr.old_cents);

    const adj = await tx.query(
      `insert into residual_lines (processing_account_id, processor, mid, month, source_line_id, net_cents, kind, parent_line_id, created_by)
       values ($1,$2,$3,$4,$5,$6,'adjustment',$7,$8) returning *`,
      [original.processing_account_id, original.processor, original.mid, original.month,
        `${original.source_line_id}#adj${String(corr.id).slice(0, 8)}`, delta, original.id, req.user.id],
    );
    const updated = await tx.query(
      `update corrections set status = 'approved', decided_by = $1, decided_at = now(), adjustment_line_id = $2
        where id = $3 returning *`,
      [req.user.id, adj.rows[0].id, req.params.id],
    );
    return { before: corr, after: updated.rows[0], adjustment: adj.rows[0], delta };
  });
  await logAudit(req, 'correction.approved', 'correction', req.params.id, {
    before: result.before, after: result.after, note: `delta ${result.delta} cents posted as linked adjustment`,
  });
  res.json(result);
}));

router.post('/:id/reject', requireAuth, requireCapability(can.approveCorrections, 'Only the owner can reject corrections'), wrap(async (req, res) => {
  const note = String(req.body?.note || '').trim();
  const result = await withTx(async (tx) => {
    const cur = await tx.query('select * from corrections where id = $1 for update', [req.params.id]);
    if (!cur.rows[0]) throw new HttpError(404, 'Correction not found');
    if (cur.rows[0].status !== 'pending') throw new HttpError(400, `Correction is already ${cur.rows[0].status}`);
    const updated = await tx.query(
      `update corrections set status = 'rejected', decided_by = $1, decided_at = now(), note = coalesce(note,'') || $2
        where id = $3 returning *`,
      [req.user.id, note ? ` | rejected: ${note}` : '', req.params.id],
    );
    return { before: cur.rows[0], after: updated.rows[0] };
  });
  await logAudit(req, 'correction.rejected', 'correction', req.params.id, { before: result.before, after: result.after, note });
  res.json(result);
}));

export default router;
