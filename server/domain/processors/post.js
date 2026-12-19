// Posting the non-residual feeds into their proper records. Each one goes where the existing controls
// already expect it: volume into settled_volume, deposits into the deposits table as UNAPPLIED (the
// owner applies them, which is the control that raises or clears a shortfall hold), and chargebacks into
// disputes, which is where the case and deadline logic already lives. Nothing here bypasses the month
// lock, the approval path or the audit.

import { withTx } from '../../db.js';
import { assertMonthsOpen } from '../periods.js';

/** Money arrives as dollars, cents or a formatted string depending on the feed; the unit is declared. */
export function toCents(value, unit = 'cents') {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (text === '') return null;
  const cleaned = text.replace(/[^0-9.-]/g, '');
  if (cleaned === '' || !/[0-9]/.test(cleaned)) return null;
  const number = Number(cleaned);
  if (!Number.isFinite(number)) return null;
  if (unit === 'dollars') return Math.round(number * 100);
  return Math.round(number);
}

export function monthOf(value) {
  const text = String(value || '').trim();
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(text)) return text;
  if (/^\d{6}$/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}`;
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 7);
  return null;
}

const isoDate = (value) => {
  const text = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
};

/**
 * Settled volume: one row per batch, idempotent on processor + mid + batch reference. A locked month
 * refuses the whole batch of rows, so a closed month never changes underneath the client.
 */
export async function postSettledVolume({ processor, rows, source = 'api', syncRunId = null, userId = null }) {
  const accepted = [];
  const rejected = [];
  for (const row of rows) {
    const month = row.month || monthOf(row.settlement_date);
    const net = toCents(row.net, row.unit || 'dollars');
    if (!row.mid) { rejected.push({ row, reason: 'mid is missing' }); continue; }
    if (!row.batch_reference) { rejected.push({ row, reason: 'batch reference is missing' }); continue; }
    if (!month) { rejected.push({ row, reason: `settlement date "${row.settlement_date ?? ''}" is not a date` }); continue; }
    if (net === null) { rejected.push({ row, reason: 'net amount is missing' }); continue; }
    accepted.push({
      mid: String(row.mid).trim(),
      month,
      batch_reference: String(row.batch_reference).trim(),
      settlement_date: isoDate(row.settlement_date),
      gross_cents: toCents(row.gross, row.unit || 'dollars') ?? 0,
      refund_cents: toCents(row.refunds, row.unit || 'dollars') ?? 0,
      net_cents: net,
      transaction_count: Number(String(row.count ?? '0').replace(/[^0-9]/g, '')) || 0,
    });
  }
  if (!accepted.length) return { posted: 0, duplicates: 0, rejected };

  await assertMonthsOpen([...new Set(accepted.map((r) => r.month))]);
  return withTx(async (tx) => {
    let posted = 0;
    let duplicates = 0;
    for (const row of accepted) {
      const ins = await tx.query(
        `insert into settled_volume (processor, mid, month, batch_reference, settlement_date, gross_cents, refund_cents, net_cents, transaction_count, source, sync_run_id, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         on conflict (processor, mid, batch_reference) do nothing returning id`,
        [processor, row.mid, row.month, row.batch_reference, row.settlement_date, row.gross_cents, row.refund_cents, row.net_cents, row.transaction_count, source, syncRunId, userId],
      );
      if (ins.rows[0]) posted += 1; else duplicates += 1;
    }
    return { posted, duplicates, rejected };
  });
}

/**
 * Deposits: recorded as UNAPPLIED. Applying one is a separate, audited decision that raises or clears
 * the shortfall hold, so a feed never silently closes a month's gap.
 */
export async function postDeposits({ processor, rows, userId = null }) {
  const accepted = [];
  const rejected = [];
  for (const row of rows) {
    const month = row.month || monthOf(row.date);
    const amount = toCents(row.amount, row.unit || 'cents');
    if (!row.reference) { rejected.push({ row, reason: 'deposit reference is missing' }); continue; }
    if (!month) { rejected.push({ row, reason: `month could not be read from "${row.date ?? row.month ?? ''}"` }); continue; }
    if (amount === null || amount < 0) { rejected.push({ row, reason: 'deposit amount is missing or negative' }); continue; }
    accepted.push({ reference: String(row.reference).trim(), month, amount });
  }
  if (!accepted.length) return { posted: 0, duplicates: 0, rejected };

  await assertMonthsOpen([...new Set(accepted.map((r) => r.month))]);
  return withTx(async (tx) => {
    let posted = 0;
    let duplicates = 0;
    for (const row of accepted) {
      const ins = await tx.query(
        `insert into deposits (processor, month, reference, amount_cents)
         values ($1,$2,$3,$4) on conflict (processor, month, reference) do nothing returning id`,
        [processor, row.month, row.reference, row.amount],
      );
      if (ins.rows[0]) posted += 1; else duplicates += 1;
    }
    return { posted, duplicates, rejected };
  });
}

/**
 * Chargebacks: recorded as disputes with the same default evidence window the manual route uses, so the
 * deadline logic and the morning list pick them up. Idempotent on the case number.
 */
export async function postChargebacks({ processor, rows, userId = null }) {
  const accepted = [];
  const rejected = [];
  for (const row of rows) {
    const amount = toCents(row.amount, row.unit || 'cents');
    if (!row.case_number) { rejected.push({ row, reason: 'case number is missing' }); continue; }
    if (amount === null || amount < 0) { rejected.push({ row, reason: 'case amount is missing or negative' }); continue; }
    accepted.push({
      case_number: String(row.case_number).trim(),
      amount,
      reason_code: row.reason_code ? String(row.reason_code).slice(0, 40) : null,
      received_at: isoDate(row.received_at) || new Date().toISOString().slice(0, 10),
      mid: row.mid ? String(row.mid).trim() : null,
    });
  }
  if (!accepted.length) return { posted: 0, duplicates: 0, rejected };

  return withTx(async (tx) => {
    let posted = 0;
    let duplicates = 0;
    for (const row of accepted) {
      const account = row.mid
        ? await tx.query('select id from processing_accounts where processor = $1 and mid = $2 limit 1', [processor, row.mid])
        : { rows: [] };
      const ins = await tx.query(
        `insert into disputes (case_number, processing_account_id, amount_cents, reason_code, received_at, evidence_due_at, source_timezone)
         values ($1,$2,$3,$4,$5::date,$5::date + interval '7 days','America/New_York')
         on conflict (case_number) do nothing returning id`,
        [row.case_number, account.rows[0]?.id || null, row.amount, row.reason_code, row.received_at],
      );
      if (ins.rows[0]) posted += 1; else duplicates += 1;
    }
    return { posted, duplicates, rejected };
  });
}
