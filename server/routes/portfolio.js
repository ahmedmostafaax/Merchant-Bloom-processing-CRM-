import express from 'express';
import { many, one } from '../db.js';
import { HttpError, requireAuth, requireCapability, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { parseMoneyToCents } from '../lib/money.js';

const router = express.Router();
const canWrite = (u) => u.role === 'OWNER' || u.role === 'EDITOR';

/**
 * A portfolio is bought on anonymised numbers, so everything here is computed from the deal's own
 * accounts and never from the live book. Merging records the decision; it does not create merchants.
 */
export function dealMetrics({ deal, accounts }) {
  const months = [...new Set(accounts.flatMap((a) => Object.keys(a.monthly_cents || {})))].sort();
  const monthly = months.map((month) => ({
    month,
    residual_cents: accounts.reduce((s, a) => s + Number((a.monthly_cents || {})[month] || 0), 0),
    accounts_paying: accounts.filter((a) => Number((a.monthly_cents || {})[month] || 0) > 0).length,
  }));
  const trailing = monthly.slice(-3);
  const trailingAvg = trailing.length ? Math.round(trailing.reduce((s, m) => s + m.residual_cents, 0) / trailing.length) : 0;
  const annualised = trailingAvg * 12;
  const cost = Number(deal.acquisition_cost_cents || 0);
  const churned = accounts.filter((a) => a.churned).length;
  return {
    months: monthly,
    trailing_avg_cents: trailingAvg,
    annualised_cents: annualised,
    accounts: accounts.length,
    churned,
    churn_pct: accounts.length ? Math.round((churned / accounts.length) * 10000) / 100 : 0,
    terminal_units: accounts.reduce((s, a) => s + Number(a.terminal_units || 0), 0),
    terminal_liabilities_cents: Number(deal.terminal_liabilities_cents || 0),
    payback_months: trailingAvg > 0 ? Math.round((cost / trailingAvg) * 10) / 10 : null,
    multiple: annualised > 0 ? Math.round((cost / annualised) * 100) / 100 : null,
  };
}

async function loadDeal(id) {
  const deal = await one('select * from acquisition_deals where id = $1', [id]);
  if (!deal) throw new HttpError(404, 'Deal not found');
  const accounts = await many('select * from acquisition_accounts where deal_id = $1 order by anonymised_ref', [id]);
  return { deal, accounts };
}

router.get('/deals', requireAuth, requireCapability(canWrite, 'Only staff can see the acquisition workspace'), wrap(async (_req, res) => {
  const deals = await many('select * from acquisition_deals order by created_at desc');
  const accounts = await many('select * from acquisition_accounts');
  res.json({
    deals: deals.map((d) => ({ ...d, metrics: dealMetrics({ deal: d, accounts: accounts.filter((a) => a.deal_id === d.id) }) })),
    note: 'Separate workspace. Nothing here is part of the live book until a person imports the real portfolio.',
  });
}));

router.get('/deals/:id', requireAuth, requireCapability(canWrite, 'Only staff can see the acquisition workspace'), wrap(async (req, res) => {
  const { deal, accounts } = await loadDeal(req.params.id);
  res.json({ deal, accounts, metrics: dealMetrics({ deal, accounts }) });
}));

router.post('/deals', requireAuth, requireCapability(canWrite, 'Only staff can open a deal'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.name) throw new HttpError(400, 'name is required');
  const cost = b.acquisition_cost_usd !== undefined ? parseMoneyToCents(b.acquisition_cost_usd) : Number(b.acquisition_cost_cents || 0);
  const liabilities = b.terminal_liabilities_usd !== undefined ? parseMoneyToCents(b.terminal_liabilities_usd) : Number(b.terminal_liabilities_cents || 0);
  if (!Number.isFinite(cost) || cost < 0) throw new HttpError(400, 'acquisition cost must be a decimal amount');
  if (!Number.isFinite(liabilities) || liabilities < 0) throw new HttpError(400, 'terminal liabilities must be a decimal amount');
  const row = await one(
    `insert into acquisition_deals (name, acquisition_cost_cents, terminal_liabilities_cents, transfer_rights, created_by)
     values ($1,$2,$3,$4,$5) returning *`,
    [b.name, cost, liabilities, b.transfer_rights || null, req.user.id],
  );
  await logAudit(req, 'acquisition.deal_opened', 'acquisition_deal', row.id, { note: b.name });
  res.status(201).json({ deal: row });
}));

router.post('/deals/:id/accounts', requireAuth, requireCapability(canWrite, 'Only staff can add a portfolio account'), wrap(async (req, res) => {
  const { deal } = await loadDeal(req.params.id);
  if (deal.status === 'merged') throw new HttpError(409, 'This deal is already merged');
  const b = req.body || {};
  if (!b.anonymised_ref) throw new HttpError(400, 'anonymised_ref is required');
  const monthly = {};
  for (const [k, v] of Object.entries(b.monthly_cents || b.monthly || {})) {
    if (!/^\d{4}-\d{2}$/.test(k)) throw new HttpError(400, 'monthly keys must look like 2026-11');
    monthly[k] = Number(v);
  }
  const row = await one(
    `insert into acquisition_accounts (deal_id, anonymised_ref, group_name, processor, monthly_cents, churned, terminal_units)
     values ($1,$2,$3,$4,$5::jsonb,$6,$7)
     on conflict (deal_id, anonymised_ref) do update set group_name = excluded.group_name,
       processor = excluded.processor, monthly_cents = excluded.monthly_cents,
       churned = excluded.churned, terminal_units = excluded.terminal_units
     returning *`,
    [deal.id, b.anonymised_ref, b.group_name || null, b.processor || null, JSON.stringify(monthly), b.churned === true, Number(b.terminal_units || 0)],
  );
  await logAudit(req, 'acquisition.account_added', 'acquisition_deal', deal.id, { note: b.anonymised_ref });
  res.status(201).json({ account: row });
}));

router.post('/deals/:id/accounts/:accountId/verify', requireAuth, requireCapability(canWrite, 'Only staff can verify a portfolio account'), wrap(async (req, res) => {
  const row = await one(
    `update acquisition_accounts set verified = true where id = $1 and deal_id = $2 returning *`,
    [req.params.accountId, req.params.id],
  );
  if (!row) throw new HttpError(404, 'Portfolio account not found');
  await logAudit(req, 'acquisition.account_verified', 'acquisition_deal', req.params.id, { note: row.anonymised_ref });
  res.json({ account: row });
}));

router.post('/deals/:id/decide', requireAuth, requireCapability((u) => u.role === 'OWNER', 'Only the owner can approve a deal'), wrap(async (req, res) => {
  const { deal } = await loadDeal(req.params.id);
  const decision = (req.body || {}).decision;
  if (!['approve', 'reject'].includes(decision)) throw new HttpError(400, 'decision must be approve or reject');
  if (deal.status !== 'draft') throw new HttpError(409, `This deal is already ${deal.status}`);
  const row = await one(
    `update acquisition_deals set status = $2, approved_by = $3, approved_at = now() where id = $1 returning *`,
    [deal.id, decision === 'approve' ? 'approved' : 'rejected', req.user.id],
  );
  await logAudit(req, 'acquisition.decided', 'acquisition_deal', deal.id, { note: decision });
  res.json({ deal: row });
}));

router.post('/deals/:id/merge', requireAuth, requireCapability((u) => u.role === 'OWNER', 'Only the owner can merge a deal'), wrap(async (req, res) => {
  const { deal, accounts } = await loadDeal(req.params.id);
  if (deal.status !== 'approved') throw new HttpError(409, 'Approve the deal before merging it');
  if (accounts.length === 0) throw new HttpError(409, 'A deal with no accounts cannot be merged');
  const unverified = accounts.filter((a) => !a.verified);
  if (unverified.length > 0) throw new HttpError(409, `${unverified.length} portfolio account(s) still unverified: ${unverified.map((a) => a.anonymised_ref).join(', ')}`);
  const row = await one(
    `update acquisition_deals set status = 'merged', merged_at = now() where id = $1 returning *`,
    [deal.id],
  );
  await logAudit(req, 'acquisition.merged', 'acquisition_deal', deal.id, { note: `${accounts.length} accounts` });
  res.json({
    deal: row,
    book_changed: false,
    note: 'Recorded as merged. The live book is untouched: real merchants are imported from the signed portfolio file, not from anonymised figures.',
  });
}));

export default router;
