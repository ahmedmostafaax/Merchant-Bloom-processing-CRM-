import { many } from '../db.js';
import { HttpError } from '../http.js';

/**
 * A month closes when a payout has been released for it. After that, imports and corrections
 * for that month are refused: the client's record for a closed month never changes underneath it.
 */
export async function lockedMonths() {
  const rows = await many('select distinct month from payouts order by month');
  return rows.map((r) => r.month);
}

export async function assertMonthsOpen(months, db = null) {
  const list = [...new Set((months || []).filter(Boolean))];
  if (!list.length) return;
  const rows = db
    ? (await db.query('select distinct month from payouts where month = any($1::text[])', [list])).rows
    : await many('select distinct month from payouts where month = any($1::text[])', [list]);
  if (rows.length) {
    const locked = rows.map((r) => r.month).join(', ');
    throw new HttpError(409, `Month ${locked} is locked: a payout has already been released for it`);
  }
}
