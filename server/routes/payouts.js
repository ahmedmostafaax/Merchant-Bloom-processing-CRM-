import express from 'express';
import { many, one, withTx } from '../db.js';
import { requireAuth, requireCapability, HttpError, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { can } from '../rbac.js';
import { payoutProvider } from '../adapters/payouts/index.js';

const router = express.Router();

router.get('/', requireAuth, wrap(async (req, res) => {
  const params = [];
  let filter = '';
  if (!['OWNER', 'EDITOR'].includes(req.user.role)) {
    params.push(req.user.partner_id);
    filter = `where p.partner_id = $${params.length}`;
  }
  const rows = await many(
    `select p.id, p.month, p.amount_cents, p.status, p.released_at, p.idempotency_key, p.payout_reference,
            pa.name as partner_name, u.email as released_by
       from payouts p join partners pa on pa.id = p.partner_id left join users u on u.id = p.released_by
      ${filter} order by p.released_at desc limit 100`, params,
  );
  res.json({ payouts: rows });
}));

/**
 * Simulated payout release. Requires a published pay order for the month and no open holds.
 * Idempotent: the (partner, month) key means a second release returns the same payout.
 */
router.post('/', requireAuth, requireCapability(can.releasePayout, 'Only the owner can release a payout'), wrap(async (req, res) => {
  const partnerId = String(req.body?.partner_id || '');
  const month = String(req.body?.month || '');
  if (!partnerId || !/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, 'partner_id and month (YYYY-MM) are required');

  const result = await withTx(async (tx) => {
    const key = `${partnerId}:${month}`;
    const existing = await tx.query('select * from payouts where idempotency_key = $1', [key]);
    if (existing.rows[0]) return { already_released: true, payout: existing.rows[0] };

    const version = await tx.query(
      `select * from pay_order_versions where month = $1 and status = 'published' order by version desc limit 1`, [month],
    );
    if (!version.rows[0]) throw new HttpError(400, `No published pay order for ${month}`);

    const amount = await tx.query(
      `select coalesce(sum(partner_cents),0)::bigint as total from pay_order_lines
        where pay_order_version_id = $1 and partner_id = $2`, [version.rows[0].id, partnerId],
    );
    const cents = Number(amount.rows[0].total);
    if (cents <= 0) throw new HttpError(400, 'Nothing is payable to that partner for this month');

    const openHolds = await tx.query(
      // An OVERPAYMENT hold is a cash question about the processor month, not a partner question: it is
      // shown on the deposits screen and the owner list, and it never stops someone being paid.
      `select id, kind, status, reason, amount_cents from holds
        where status = 'open' and kind <> 'OVERPAYMENT' and month = $1 and (partner_id = $2 or partner_id is null)`, [month, partnerId],
    );
    if (openHolds.rows.length) {
      throw new HttpError(409, 'Payout is held until every open hold for the month is cleared or verified', {
        holds: openHolds.rows,
      });
    }

    const p = await tx.query(
      `insert into payouts (partner_id, month, amount_cents, idempotency_key, released_by)
       values ($1,$2,$3,$4,$5)
       on conflict (idempotency_key) do nothing
       returning *`,
      [partnerId, month, cents, key, req.user.id],
    );
    if (!p.rows[0]) {
      // A concurrent release won the race: return the payout that exists instead of a duplicate.
      const existingRow = await tx.query('select * from payouts where idempotency_key = $1', [key]);
      return { already_released: true, payout: existingRow.rows[0] };
    }

    // The provider moves the money; the ledger above is ours. Simulated today, so nothing leaves.
    const released = await payoutProvider.release({
      partnerId,
      partnerName: null,
      month,
      amountCents: cents,
      idempotencyKey: key,
      payoutId: p.rows[0].id,
    });
    await tx.query('update payouts set payout_reference = $1 where id = $2', [released.reference, p.rows[0].id]);
    return {
      already_released: false,
      payout: { ...p.rows[0], payout_reference: released.reference },
      amount_cents: cents,
      provider: released,
    };
  });

  await logAudit(req, 'payout.released', 'payout', result.payout.id, { after: result.payout });
  res.json(result);
}));

export default router;
