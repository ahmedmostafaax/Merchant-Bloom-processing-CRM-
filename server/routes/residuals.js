import express from 'express';
import { many, one } from '../db.js';
import { requireAuth, wrap } from '../http.js';
import { accountVisibilitySql, isStaff } from '../rbac.js';

const router = express.Router();

router.get('/', requireAuth, wrap(async (req, res) => {
  const params = [];
  const vis = accountVisibilitySql(req.user, params, 'pa');
  const where = [vis];
  if (req.query.month) { params.push(String(req.query.month)); where.push(`r.month = $${params.length}`); }
  if (req.query.processor) { params.push(String(req.query.processor)); where.push(`r.processor = $${params.length}`); }
  if (req.query.mid) { params.push(String(req.query.mid)); where.push(`r.mid = $${params.length}`); }
  const rows = await many(
    `select r.id, r.processor, r.mid, r.month, r.source_line_id, r.net_cents, r.kind, r.reason, r.parent_line_id, r.created_at,
            p.name as partner_name, a.split_pct
       from residual_lines r
       join processing_accounts pa on pa.id = r.processing_account_id
       left join assignments a on a.processing_account_id = pa.id and a.effective_to is null
       left join partners p on p.id = a.partner_id
      where ${where.join(' and ')}
      order by r.month desc, r.processor, r.mid, r.source_line_id limit 500`,
    params,
  );
  const total = rows.reduce((acc, r) => acc + Number(r.net_cents), 0);
  res.json({ lines: rows, total_cents: total, count: rows.length });
}));

router.get('/summary', requireAuth, wrap(async (req, res) => {
  const params = [];
  const vis = accountVisibilitySql(req.user, params, 'pa');
  let monthFilter = '';
  if (req.query.month) { params.push(String(req.query.month)); monthFilter = `and r.month = $${params.length}`; }
  const byProcessor = await many(
    `select r.processor, r.month, count(*)::int as lines, coalesce(sum(r.net_cents),0)::bigint as total_cents
       from residual_lines r join processing_accounts pa on pa.id = r.processing_account_id
      where ${vis} ${monthFilter}
      group by r.processor, r.month order by r.month desc, r.processor`,
    params,
  );
  const unresolvedParams = [];
  const unresolvedScope = isStaff(req.user) ? '' : (unresolvedParams.push(req.user.partner_id), ' and partner_id = $1');
  const unresolved = await one(
    `select coalesce(sum(greatest(amount_cents,0)),0)::bigint as cents,
            count(*)::int as open_count,
            coalesce(sum(-amount_cents) filter (where amount_cents < 0),0)::bigint as reversal_cents,
            count(*) filter (where amount_cents < 0)::int as reversal_count
       from exceptions where status = 'open' and type <> 'HOUSE_ACCOUNT'${unresolvedScope}`,
    unresolvedParams,
  );
  res.json({ by_processor: byProcessor, unresolved });
}));

export default router;
