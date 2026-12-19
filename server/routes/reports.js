import express from 'express';
import { many, one } from '../db.js';
import { HttpError, requireAuth, requireCapability, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { csvRow } from '../lib/csv.js';
import { can, isStaff } from '../rbac.js';
import { centsToDecimalString } from '../lib/money.js';

const router = express.Router();

const MONEY_STATES = ['earned', 'held', 'approved', 'paid', 'reversed'];

/**
 * One dashboard for the owner: volume, funds due versus received, partner balances in the five
 * money states, missing statements, cases and deadlines, with the refresh time.
 */
router.get('/dashboard', requireAuth, requireCapability(isStaff, 'Partners see their own figures on the pay orders page'), wrap(async (req, res) => {
  const partnerFilter = req.query.partner_id ? String(req.query.partner_id) : null;

  const volume = await many(
    `select month, processor, count(*)::int as lines, coalesce(sum(net_cents),0)::bigint as total_cents
       from residual_lines group by month, processor order by month desc, processor limit 24`,
  );

  const daily = await many(
    `select date_trunc('day', created_at)::date as day, coalesce(sum(net_cents),0)::bigint as total_cents, count(*)::int as lines
       from residual_lines where created_at > now() - interval '30 days'
      group by 1 order by 1 desc`,
  );

  const reconciliations = await many(
    `select r.processor, r.month,
            coalesce(sum(r.net_cents),0)::bigint as due_cents,
            coalesce((select sum(d.amount_cents) from deposits d where d.processor = r.processor and d.month = r.month and d.status = 'applied'),0)::bigint as received_cents
       from residual_lines r group by r.processor, r.month order by r.month desc, r.processor limit 24`,
  );

  const earned = await one(
    `select coalesce(sum(partner_cents),0)::bigint as cents from pay_order_lines l
       join pay_order_versions v on v.id = l.pay_order_version_id
      where v.status = 'published' ${partnerFilter ? 'and l.partner_id = $1' : ''}`,
    partnerFilter ? [partnerFilter] : [],
  );
  const paid = await one(
    `select coalesce(sum(amount_cents),0)::bigint as cents from payouts ${partnerFilter ? 'where partner_id = $1' : ''}`,
    partnerFilter ? [partnerFilter] : [],
  );
  const held = await one(
    `select coalesce(sum(greatest(amount_cents,0)),0)::bigint as cents,
            count(*)::int as n,
            count(*) filter (where amount_cents < 0)::int as reversal_n,
            coalesce(sum(-amount_cents) filter (where amount_cents < 0),0)::bigint as reversal_cents
       from exceptions where status = 'open' and type <> 'HOUSE_ACCOUNT'`,
  );
  const reversed = await one(
    `select coalesce(sum(net_cents),0)::bigint as cents from residual_lines where kind = 'adjustment' and net_cents < 0`,
  );
  const approved = await one(
    `select coalesce(sum(partner_total_cents),0)::bigint as cents from pay_order_versions where status = 'published'`,
  );

  const missingStatements = await many(
    `select pa.processor, count(*)::int as accounts
       from processing_accounts pa
      where pa.status = 'active'
        and not exists (
          select 1 from residual_lines rl
           where rl.processor = pa.processor
             and rl.month = to_char(now() - interval '1 month', 'YYYY-MM'))
      group by pa.processor order by pa.processor`,
  );

  const cases = await one(
    `select count(*) filter (where status = 'open')::int as open_cases,
            count(*) filter (where route_status = 'needs_review')::int as needs_review,
            count(*) filter (where response_target_at < now() and first_response_at is null)::int as overdue
       from support_cases`,
  );
  const disputes = await one(
    `select count(*) filter (where outcome = 'pending')::int as open_disputes,
            count(*) filter (where outcome = 'pending' and evidence_due_at < now() and submitted_at is null)::int as overdue,
            coalesce(sum(amount_cents) filter (where outcome = 'pending'),0)::bigint as at_risk_cents
       from disputes`,
  );

  res.json({
    refreshed_at: new Date().toISOString(),
    volume_by_month: volume,
    daily_volume: daily,
    funds: reconciliations,
    balances: {
      earned_cents: Number(earned.cents),
      approved_cents: Number(approved.cents),
      held_cents: Number(held.cents),
      held_count: held.n,
      held_reversal_count: held.reversal_n,
      held_reversal_cents: Number(held.reversal_cents),
      paid_cents: Number(paid.cents),
      reversed_cents: Number(reversed.cents),
      states: MONEY_STATES,
    },
    missing_statements: missingStatements,
    cases,
    disputes,
  });
}));

/** Drill-down: group -> location -> source row. */
router.get('/volume', requireAuth, requireCapability(isStaff, 'Partners see their own figures on the pay orders page'), wrap(async (req, res) => {
  const month = req.query.month ? String(req.query.month) : null;
  const groupBy = String(req.query.group_by || 'processor');
  const params = [];
  let where = '';
  if (month) { params.push(month); where = `where r.month = $${params.length}`; }

  if (groupBy === 'location') {
    const rows = await many(
      `select b.legal_name as business, l.name as location, r.processor, r.mid, r.month,
              count(*)::int as lines, coalesce(sum(r.net_cents),0)::bigint as total_cents
         from residual_lines r
         join processing_accounts pa on pa.id = r.processing_account_id
         join businesses b on b.id = pa.business_id
         left join locations l on l.id = pa.location_id
         ${where}
        group by b.legal_name, l.name, r.processor, r.mid, r.month
        order by total_cents desc limit 200`, params,
    );
    return res.json({ group_by: 'location', rows });
  }

  const rows = await many(
    `select r.processor, r.month, count(*)::int as lines, coalesce(sum(r.net_cents),0)::bigint as total_cents
       from residual_lines r ${where}
      group by r.processor, r.month order by total_cents desc limit 200`, params,
  );
  res.json({ group_by: 'processor', rows });
}));

router.get('/volume/source', requireAuth, requireCapability(isStaff, 'Partners see their own figures on the pay orders page'), wrap(async (req, res) => {
  const params = [];
  const where = [];
  if (req.query.month) { params.push(String(req.query.month)); where.push(`r.month = $${params.length}`); }
  if (req.query.processor) { params.push(String(req.query.processor)); where.push(`r.processor = $${params.length}`); }
  if (req.query.mid) { params.push(String(req.query.mid)); where.push(`r.mid = $${params.length}`); }
  const rows = await many(
    `select r.id, r.processor, r.mid, r.month, r.source_line_id, r.net_cents, r.kind, r.created_at
       from residual_lines r ${where.length ? `where ${where.join(' and ')}` : ''}
      order by r.month desc, r.processor, r.mid, r.source_line_id limit 500`, params,
  );
  res.json({ rows });
}));

/**
 * CPA export: payment evidence by payee and year. Tax identifiers are excluded from ordinary
 * exports; the owner can add the last four digits with include_tax_ids=1, which is audited.
 */
router.get('/cpa-export', requireAuth, requireCapability(isStaff, 'Only staff can export payment evidence'), wrap(async (req, res) => {
  const year = String(req.query.year || new Date().getFullYear());
  if (!/^\d{4}$/.test(year)) throw new HttpError(400, 'year must be four digits');
  const includeTax = req.query.include_tax_ids === '1';
  if (includeTax && req.user.role !== 'OWNER') throw new HttpError(403, 'Only the owner can include tax identifiers');

  const payouts = await many(
    `select p.partner_id, pa.name as payee, p.month, p.amount_cents, p.released_at
       from payouts p join partners pa on pa.id = p.partner_id
      where p.month like $1 || '%' order by pa.name, p.month`, [year],
  );
  const orders = await many(
    `select l.partner_id, pa.name as payee, v.month, coalesce(sum(l.partner_cents),0)::bigint as approved_cents
       from pay_order_lines l
       join pay_order_versions v on v.id = l.pay_order_version_id
       join partners pa on pa.id = l.partner_id
      where v.month like $1 || '%' and v.status in ('published','superseded')
      group by l.partner_id, pa.name, v.month order by pa.name, v.month`, [year],
  );
  const taxIds = includeTax
    ? await many(`select id, tax_id_last4 from legal_owners where tax_id_last4 is not null`)
    : [];

  const header = ['payee', 'month', 'approved_usd', 'paid_usd', 'paid_on'];
  if (includeTax) header.push('tax_id_last4');
  const lines = [csvRow(header)];
  const payees = [...new Set([...orders.map((o) => o.payee), ...payouts.map((p) => p.payee)])].sort();
  for (const payee of payees) {
    const months = [...new Set([...orders.filter((o) => o.payee === payee).map((o) => o.month),
      ...payouts.filter((p) => p.payee === payee).map((p) => p.month)])].sort();
    for (const month of months) {
      const approved = orders.find((o) => o.payee === payee && o.month === month);
      const paid = payouts.find((p) => p.payee === payee && p.month === month);
      const row = [payee, month, centsToDecimalString(Number(approved?.approved_cents || 0)),
        centsToDecimalString(Number(paid?.amount_cents || 0)), paid ? String(paid.released_at).slice(0, 10) : ''];
      if (includeTax) row.push(taxIds[0]?.tax_id_last4 || '');
      lines.push(csvRow(row));
    }
  }

  await logAudit(req, 'report.cpa_export', 'report', year, { note: `${payees.length} payees${includeTax ? ', tax ids included' : ''}` });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="cpa-payment-evidence-${year}.csv"`);
  res.send(lines.join('\n'));
}));

export default router;
