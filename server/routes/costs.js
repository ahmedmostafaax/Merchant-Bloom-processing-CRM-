import express from 'express';
import { many, one } from '../db.js';
import { HttpError, requireAuth, requireCapability, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { parseMoneyToCents } from '../lib/money.js';

const router = express.Router();
const canWrite = (u) => u.role === 'OWNER' || u.role === 'EDITOR';

// ---------------------------------------------------------------- C8 service cost by location

/** Cost as a share of the income it protected. 300.00 against 1,000.00 is 30.00%. */
export function costShare(costCents, incomeCents) {
  if (!Number(incomeCents)) return null;
  return Math.round((Number(costCents) / Number(incomeCents)) * 10000) / 100;
}

router.get('/summary', requireAuth, requireCapability(canWrite, 'Only staff can see service costs'), wrap(async (req, res) => {
  const month = String(req.query.month || '').trim();
  if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, 'month must look like 2026-11');

  const costs = await many(
    `select sc.kind, sc.amount_cents, sc.minutes, sc.location_id, sc.processing_account_id, l.name as location_name
       from service_costs sc
       left join locations l on l.id = sc.location_id
      where to_char(sc.at, 'YYYY-MM') = $1`,
    [month],
  );
  const income = await many(
    `select l.id as location_id, l.name as location_name, count(distinct pa.id)::int as merchants,
            coalesce(sum(r.net_cents),0)::bigint as income_cents
       from residual_lines r
       join processing_accounts pa on pa.id = r.processing_account_id
       left join locations l on l.id = pa.location_id
      where r.month = $1
      group by l.id, l.name`,
    [month],
  );

  const byLocation = new Map();
  for (const row of income) {
    byLocation.set(row.location_id, {
      location_id: row.location_id,
      location_name: row.location_name || 'Unassigned location',
      merchants: row.merchants,
      income_cents: Number(row.income_cents),
      cost_cents: 0,
      minutes: 0,
      entries: 0,
    });
  }
  for (const c of costs) {
    const key = c.location_id;
    if (!byLocation.has(key)) {
      byLocation.set(key, {
        location_id: key,
        location_name: c.location_name || 'Unassigned location',
        merchants: 0, income_cents: 0, cost_cents: 0, minutes: 0, entries: 0,
      });
    }
    const row = byLocation.get(key);
    row.cost_cents += Number(c.amount_cents);
    row.minutes += Number(c.minutes || 0);
    row.entries += 1;
  }

  const rows = [...byLocation.values()].map((r) => ({
    ...r,
    net_cents: r.income_cents - r.cost_cents,
    cost_share_pct: costShare(r.cost_cents, r.income_cents),
    cost_per_merchant_cents: r.merchants ? Math.round(r.cost_cents / r.merchants) : null,
  })).sort((a, b) => b.cost_cents - a.cost_cents || b.income_cents - a.income_cents);

  const totals = rows.reduce((acc, r) => ({
    income_cents: acc.income_cents + r.income_cents,
    cost_cents: acc.cost_cents + r.cost_cents,
    minutes: acc.minutes + r.minutes,
    merchants: acc.merchants + r.merchants,
  }), { income_cents: 0, cost_cents: 0, minutes: 0, merchants: 0 });

  const byKind = {};
  for (const c of costs) byKind[c.kind] = (byKind[c.kind] || 0) + Number(c.amount_cents);

  res.json({
    month,
    locations: rows,
    totals: { ...totals, net_cents: totals.income_cents - totals.cost_cents, cost_share_pct: costShare(totals.cost_cents, totals.income_cents) },
    by_kind: byKind,
    entries: costs.length,
  });
}));

router.get('/', requireAuth, requireCapability(canWrite, 'Only staff can see service costs'), wrap(async (req, res) => {
  const params = [];
  const where = [];
  if (req.query.month) { params.push(String(req.query.month)); where.push(`to_char(sc.at, 'YYYY-MM') = $${params.length}`); }
  const rows = await many(
    `select sc.*, l.name as location_name, b.legal_name as business_name, pa.mid, pa.processor
       from service_costs sc
       left join locations l on l.id = sc.location_id
       left join processing_accounts pa on pa.id = sc.processing_account_id
       left join businesses b on b.id = pa.business_id
      ${where.length ? `where ${where.join(' and ')}` : ''}
      order by sc.at desc, sc.created_at desc limit 300`, params,
  );
  res.json({ costs: rows });
}));

router.post('/', requireAuth, requireCapability(canWrite, 'Only staff can record a service cost'), wrap(async (req, res) => {
  const b = req.body || {};
  const kinds = ['support_time', 'terminal_subsidy', 'return', 'freight', 'other'];
  if (!kinds.includes(b.kind)) throw new HttpError(400, `kind must be one of ${kinds.join(', ')}`);
  const cents = b.amount_usd !== undefined ? parseMoneyToCents(b.amount_usd) : Number(b.amount_cents);
  if (!Number.isFinite(cents) || cents < 0) throw new HttpError(400, 'amount must be a decimal amount');
  if (!b.location_id && !b.processing_account_id) throw new HttpError(400, 'location_id or processing_account_id is required');

  let locationId = b.location_id || null;
  if (!locationId && b.processing_account_id) {
    const acct = await one('select location_id from processing_accounts where id = $1', [b.processing_account_id]);
    if (!acct) throw new HttpError(404, 'Processing account not found');
    locationId = acct.location_id;
  }

  const row = await one(
    `insert into service_costs (location_id, processing_account_id, kind, amount_cents, minutes, at, note, created_by)
     values ($1,$2,$3,$4,$5, coalesce($6::date, current_date), $7, $8) returning *`,
    [locationId, b.processing_account_id || null, b.kind, cents, b.minutes === undefined ? null : Number(b.minutes),
      b.at || null, b.note || null, req.user.id],
  );
  await logAudit(req, 'service_cost.recorded', 'service_cost', row.id, { note: `${b.kind} ${cents} cents` });
  res.status(201).json({ cost: row });
}));

// ---------------------------------------------------------------- exits (why merchants leave)

router.get('/exits', requireAuth, requireCapability(canWrite, 'Only staff can see exits'), wrap(async (_req, res) => {
  const rows = await many(
    `select e.*, b.legal_name as business_name, pa.mid, pa.processor, l.name as location_name
       from merchant_exits e
       join processing_accounts pa on pa.id = e.processing_account_id
       join businesses b on b.id = pa.business_id
       left join locations l on l.id = pa.location_id
      order by e.at desc limit 300`,
  );
  const byReason = {};
  const byOutcome = {};
  for (const r of rows) {
    byReason[r.reason] = (byReason[r.reason] || 0) + 1;
    byOutcome[r.outcome] = (byOutcome[r.outcome] || 0) + 1;
  }
  res.json({ exits: rows, by_reason: byReason, by_outcome: byOutcome, total: rows.length });
}));

router.post('/exits', requireAuth, requireCapability(canWrite, 'Only staff can record an exit'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.processing_account_id) throw new HttpError(400, 'processing_account_id is required');
  if (!b.reason) throw new HttpError(400, 'reason is required');
  if (!b.outcome) throw new HttpError(400, 'outcome is required');
  const acct = await one('select id from processing_accounts where id = $1', [b.processing_account_id]);
  if (!acct) throw new HttpError(404, 'Processing account not found');
  const row = await one(
    `insert into merchant_exits (processing_account_id, reason, outcome, at, notes, created_by)
     values ($1,$2,$3, coalesce($4::date, current_date), $5, $6) returning *`,
    [b.processing_account_id, b.reason, b.outcome, b.at || null, b.notes || null, req.user.id],
  );
  await logAudit(req, 'merchant.exit_recorded', 'merchant_exit', row.id, { note: `${b.reason} / ${b.outcome}` });
  res.status(201).json({ exit: row });
}));

export default router;
