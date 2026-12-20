import { withTx } from '../db.js';
import { parseCsv, requireColumns } from '../lib/csv.js';
import { parseMoneyToCents } from '../lib/money.js';
import { HttpError } from '../http.js';

/** What the processor owed us for a month: posted residual lines (originals + approved adjustments). */
export async function expectedCents(tx, processor, month) {
  const r = await tx.query(
    `select coalesce(sum(net_cents),0)::bigint as total from residual_lines where processor = $1 and month = $2`,
    [processor, month],
  );
  return Number(r.rows[0].total);
}

export async function appliedCents(tx, processor, month) {
  const r = await tx.query(
    `select coalesce(sum(amount_cents),0)::bigint as total from deposits
      where processor = $1 and month = $2 and status = 'applied'`,
    [processor, month],
  );
  return Number(r.rows[0].total);
}

export async function reconciliation(tx, processor, month) {
  const expected = await expectedCents(tx, processor, month);
  const applied = await appliedCents(tx, processor, month);
  const holds = await tx.query(
    `select id, kind, status, amount_cents, reason from holds
      where coalesce(processor,'') = coalesce($1,'') and coalesce(month,'') = coalesce($2,'')
      order by created_at desc`, [processor, month],
  );
  return { expected_cents: expected, applied_cents: applied, gap_cents: expected - applied, holds: holds.rows };
}

export async function importBankFile(user, { filename, csv }) {
  const parsed = parseCsv(csv);
  requireColumns(parsed, ['processor', 'month', 'reference', 'amount_usd']);
  return withTx(async (tx) => {
    const out = [];
    for (let i = 0; i < parsed.rows.length; i += 1) {
      const row = parsed.rows[i];
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(row.month || '').trim())) {
        throw new HttpError(400, `Row ${parsed.rowNumbers[i]}: month "${row.month}" must look like 2026-11`);
      }
      const cents = parseMoneyToCents(row.amount_usd);
      if (cents !== null && cents < 0) {
        throw new HttpError(400, `Row ${parsed.rowNumbers[i]}: a deposit amount cannot be negative`);
      }
      if (cents === null) {
        out.push({ row_no: parsed.rowNumbers[i], reference: row.reference, status: 'invalid', message: `amount "${row.amount_usd}" is not valid` });
        continue;
      }
      const ins = await tx.query(
        `insert into deposits (processor, month, reference, amount_cents)
         values ($1,$2,$3,$4)
         on conflict (processor, month, reference) do nothing returning *`,
        [row.processor.trim(), row.month.trim(), row.reference.trim(), cents],
      );
      if (ins.rows[0]) out.push({ row_no: parsed.rowNumbers[i], reference: row.reference, status: 'created', deposit: ins.rows[0] });
      else out.push({ row_no: parsed.rowNumbers[i], reference: row.reference, status: 'duplicate', message: 'deposit reference already recorded' });
    }
    return { rows: out };
  });
}

/**
 * Apply one deposit to its processor/month. Shortfall holds are raised or cleared here.
 * Applying the same deposit twice is a no-op that reports the same numbers.
 */
export async function applyDeposit(user, depositId) {
  return withTx(async (tx) => {
    const d = await tx.query('select * from deposits where id = $1 for update', [depositId]);
    const deposit = d.rows[0];
    if (!deposit) throw new HttpError(404, 'Deposit not found');

    // Two deposits for the same processor and month applied at the same moment must not each raise
    // their own SHORTFALL hold: both would read "no open hold" and both would insert one. A
    // transaction-scoped lock on the processor/month pair serialises them, so the second sees the
    // first's hold and updates it. Locking the holds rows cannot do this - when no hold exists yet
    // there is no row to lock, and two transactions would still both find nothing.
    await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`deposit:${deposit.processor}:${deposit.month}`]);

    const expected = await expectedCents(tx, deposit.processor, deposit.month);
    if (deposit.status === 'applied') {
      const applied = await appliedCents(tx, deposit.processor, deposit.month);
      return {
        already_applied: true,
        deposit,
        expected_cents: expected,
        applied_cents: applied,
        gap_cents: expected - applied,
      };
    }

    const appliedBefore = await appliedCents(tx, deposit.processor, deposit.month);
    const gapBefore = expected - appliedBefore;
    const gapAfter = gapBefore - Number(deposit.amount_cents);

    await tx.query(`update deposits set status = 'applied', applied_at = now(), applied_by = $1 where id = $2`, [user.id, depositId]);
    await tx.query(
      `insert into deposit_applications (deposit_id, processor, month, expected_cents, gap_before, gap_after, applied_by)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [depositId, deposit.processor, deposit.month, expected, gapBefore, gapAfter, user.id],
    );

    let holdAction = 'none';
    if (gapAfter > 0) {
      const open = await tx.query(
        `select id from holds where kind = 'SHORTFALL' and status = 'open'
           and processor = $1 and month = $2`, [deposit.processor, deposit.month],
      );
      if (open.rows[0]) {
        await tx.query('update holds set amount_cents = $1 where id = $2', [gapAfter, open.rows[0].id]);
        holdAction = 'shortfall_updated';
      } else {
        await tx.query(
          `insert into holds (kind, processor, month, reason, amount_cents, status)
           values ('SHORTFALL',$1,$2,$3,$4,'open')`,
          [deposit.processor, deposit.month, `Deposits are short of the month's residual by ${gapAfter} cents`, gapAfter],
        );
        holdAction = 'shortfall_raised';
      }
    } else if (gapAfter === 0) {
      const open = await tx.query(
        `select id from holds where kind = 'SHORTFALL' and status = 'open' and processor = $1 and month = $2`,
        [deposit.processor, deposit.month],
      );
      for (const h of open.rows) {
        await tx.query(`update holds set status = 'cleared', cleared_at = now(), cleared_by = $1, amount_cents = 0 where id = $2`,
          [user.id, h.id]);
      }
      if (open.rows.length) holdAction = 'shortfall_cleared';
    } else {
      // Money above the month total is not silently kept: it needs a person to decide what it is.
      const excess = -gapAfter;
      const open = await tx.query(
        `select id, amount_cents from holds where kind = 'OVERPAYMENT' and status = 'open' and processor = $1 and month = $2`,
        [deposit.processor, deposit.month],
      );
      if (open.rows[0]) {
        await tx.query('update holds set amount_cents = amount_cents + $1, reason = $2 where id = $3',
          [excess, `Deposits exceed the month's residual by ${excess} cents`, open.rows[0].id]);
        holdAction = 'overpayment_hold_updated';
      } else {
        await tx.query(
          `insert into holds (kind, processor, month, reason, amount_cents, status)
           values ('OVERPAYMENT',$1,$2,$3,$4,'open')`,
          [deposit.processor, deposit.month, `Deposits exceed the month's residual by ${excess} cents`, excess],
        );
        holdAction = 'overpayment_hold_raised';
      }
    }

    const applied = await appliedCents(tx, deposit.processor, deposit.month);
    return {
      already_applied: false,
      deposit,
      expected_cents: expected,
      applied_cents: applied,
      gap_before: gapBefore,
      gap_after: gapAfter,
      gap_cents: expected - applied,
      hold_action: holdAction,
    };
  });
}

/** Document holds are cleared only by an explicit owner verification. */
export async function verifyHold(user, holdId) {
  return withTx(async (tx) => {
    const h = await tx.query('select * from holds where id = $1 for update', [holdId]);
    const hold = h.rows[0];
    if (!hold) throw new HttpError(404, 'Hold not found');
    if (hold.kind === 'SHORTFALL') throw new HttpError(400, 'Shortfall holds clear from the reconciliation, not by verification');
    if (hold.status === 'verified') return { already_verified: true, hold };
    const updated = await tx.query(
      `update holds set status = 'verified', verified_at = now(), verified_by = $1 where id = $2 returning *`,
      [user.id, holdId],
    );
    return { already_verified: false, before: hold, hold: updated.rows[0] };
  });
}
