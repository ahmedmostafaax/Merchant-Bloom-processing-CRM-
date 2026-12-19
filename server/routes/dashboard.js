import express from 'express';
import { one } from '../db.js';
import { requireAuth, wrap } from '../http.js';
import { accountVisibilitySql, isStaff } from '../rbac.js';

const router = express.Router();

router.get('/', requireAuth, wrap(async (req, res) => {
  const params = [];
  const vis = accountVisibilitySql(req.user, params, 'pa');

  const accounts = await one(
    `select count(*)::int as total,
            count(*) filter (where a.id is null)::int as unassigned
       from processing_accounts pa
       left join assignments a on a.processing_account_id = pa.id and a.effective_to is null
      where ${vis}`,
    params,
  );

  const exceptions = await one(
    `select count(*) filter (where status = 'open' and type <> 'HOUSE_ACCOUNT')::int as open_count,
            coalesce(sum(greatest(amount_cents, 0)) filter (where status = 'open' and type <> 'HOUSE_ACCOUNT'),0)::bigint as unresolved_cents,
            count(*) filter (where status = 'open' and type <> 'HOUSE_ACCOUNT' and amount_cents < 0)::int as reversal_count,
            coalesce(sum(-amount_cents) filter (where status = 'open' and type <> 'HOUSE_ACCOUNT' and amount_cents < 0),0)::bigint as reversal_cents,
            count(*) filter (where status = 'open' and type = 'HOUSE_ACCOUNT')::int as house_count
       from exceptions e
      where true
        ${isStaff(req.user) ? '' : 'and e.partner_id = $1'}`,
    isStaff(req.user) ? [] : [req.user.partner_id],
  );

  const staff = isStaff(req.user);
  const imports = !staff ? { restricted: true } : await one(
    `select count(*)::int as total,
            count(*) filter (where status = 'posted')::int as posted,
            count(*) filter (where status = 'duplicate')::int as duplicates
       from import_batches`,
  );

  const corrections = !staff ? { restricted: true } : await one(`select count(*)::int as pending from corrections where status = 'pending'`);

  const holds = !staff ? { restricted: true } : await one(
    `select count(*) filter (where status = 'open')::int as open_count,
            coalesce(sum(amount_cents) filter (where status = 'open'),0)::bigint as held_cents
       from holds`,
  );

  res.json({
    role: req.user.role,
    accounts,
    exceptions,
    imports,
    corrections,
    holds,
  });
}));

export default router;
