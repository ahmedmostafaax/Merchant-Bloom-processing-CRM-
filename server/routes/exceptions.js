import express from 'express';
import { many, one, withTx } from '../db.js';
import { requireAuth, requireCapability, HttpError, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { can, isStaff } from '../rbac.js';

const router = express.Router();

router.get('/', requireAuth, wrap(async (req, res) => {
  const params = [];
  const where = [];
  if (!isStaff(req.user)) {
    params.push(req.user.partner_id);
    where.push(`e.partner_id = $${params.length}`);
  }
  if (req.query.status) {
    params.push(String(req.query.status));
    where.push(`e.status = $${params.length}`);
  }
  const rows = await many(
    `select e.id, e.type, e.status, e.processor, e.mid, e.month, e.amount_cents, e.note, e.created_at,
            e.resolved_at, e.resolution_note, p.name as partner_name, u.email as owner_email
       from exceptions e
       left join partners p on p.id = e.partner_id
       left join users u on u.id = e.owner_user_id
      ${where.length ? `where ${where.join(' and ')}` : ''}
      order by (e.status = 'open') desc, e.created_at desc limit 300`,
    params,
  );
  const totals = await one(
    `select count(*) filter (where status = 'open' and type <> 'HOUSE_ACCOUNT')::int as open_count,
            coalesce(sum(greatest(amount_cents, 0)) filter (where status = 'open' and type <> 'HOUSE_ACCOUNT'),0)::bigint as unresolved_cents,
            count(*) filter (where status = 'open' and type <> 'HOUSE_ACCOUNT' and amount_cents < 0)::int as reversal_count,
            coalesce(sum(-amount_cents) filter (where status = 'open' and type <> 'HOUSE_ACCOUNT' and amount_cents < 0),0)::bigint as reversal_cents,
            count(*) filter (where status = 'open' and type = 'HOUSE_ACCOUNT')::int as house_count,
            coalesce(sum(amount_cents) filter (where status = 'open' and type = 'HOUSE_ACCOUNT'),0)::bigint as house_cents
       from exceptions e ${isStaff(req.user) ? '' : 'where e.partner_id = $1'}`,
    isStaff(req.user) ? [] : [req.user.partner_id],
  );
  res.json({ exceptions: rows, totals });
}));

router.get('/:id', requireAuth, wrap(async (req, res) => {
  const params = [req.params.id];
  let scope = '';
  if (!isStaff(req.user)) {
    params.push(req.user.partner_id);
    scope = ` and partner_id = $${params.length}`;
  }
  const ex = await one(`select * from exceptions where id = $1${scope}`, params);
  if (!ex) throw new HttpError(404, 'Exception not found');
  const events = await many(
    `select id, at, kind, note, from_value, to_value, actor_email from exception_events
      where exception_id = $1 order by at`, [req.params.id],
  );
  res.json({ exception: ex, events });
}));

router.post('/:id/note', requireAuth, requireCapability(can.writeAccounts, 'Only the owner or an editor can note an exception'), wrap(async (req, res) => {
  const note = String(req.body?.note || '').trim();
  if (!note) throw new HttpError(400, 'A note is required');
  const ex = await one('select id from exceptions where id = $1', [req.params.id]);
  if (!ex) throw new HttpError(404, 'Exception not found');
  await one(
    `insert into exception_events (exception_id, actor_user_id, actor_email, kind, note) values ($1,$2,$3,'note',$4)`,
    [req.params.id, req.user.id, req.user.email, note],
  );
  await logAudit(req, 'exception.noted', 'exception', req.params.id, { note });
  res.status(201).json({ ok: true });
}));

router.post('/:id/reopen', requireAuth, requireCapability(can.writeAccounts, 'Only the owner or an editor can reopen an exception'), wrap(async (req, res) => {
  const ex = await one('select * from exceptions where id = $1', [req.params.id]);
  if (!ex) throw new HttpError(404, 'Exception not found');
  if (ex.status === 'open') throw new HttpError(400, 'Exception is already open');
  const updated = await one(
    `update exceptions set status = 'open', resolved_at = null, resolved_by = null where id = $1 returning *`,
    [req.params.id],
  );
  await one(
    `insert into exception_events (exception_id, actor_user_id, actor_email, kind, note, from_value, to_value)
     values ($1,$2,$3,'reopened',$4,$5,'open')`,
    [req.params.id, req.user.id, req.user.email, String(req.body?.note || '').trim() || null, ex.status],
  );
  await logAudit(req, 'exception.reopened', 'exception', req.params.id, { before: ex, after: updated });
  res.json({ exception: updated });
}));

router.post('/:id/resolve', requireAuth, requireCapability(can.writeAccounts, 'Only the owner or an editor can resolve exceptions'), wrap(async (req, res) => {
  const note = String(req.body?.note || '').trim();
  if (!note) throw new HttpError(400, 'A resolution note is required');
  const result = await withTx(async (tx) => {
    const cur = await tx.query('select * from exceptions where id = $1 for update', [req.params.id]);
    if (!cur.rows[0]) throw new HttpError(404, 'Exception not found');
    const updated = await tx.query(
      `update exceptions set status = 'resolved', resolved_at = now(), resolved_by = $1, resolution_note = $2
        where id = $3 returning *`,
      [req.user.id, note, req.params.id],
    );
    await tx.query(
      `insert into exception_events (exception_id, actor_user_id, actor_email, kind, note, from_value, to_value)
       values ($1,$2,$3,'resolved',$4,$5,'resolved')`,
      [req.params.id, req.user.id, req.user.email, note, cur.rows[0].status],
    );
    return { before: cur.rows[0], after: updated.rows[0] };
  });
  await logAudit(req, 'exception.resolved', 'exception', req.params.id, { before: result.before, after: result.after, note });
  res.json(result);
}));

router.post('/:id/assign-owner', requireAuth, requireCapability(can.writeAccounts, 'Only the owner or an editor can assign exceptions'), wrap(async (req, res) => {
  const ownerId = req.body?.owner_user_id;
  if (!ownerId) throw new HttpError(400, 'owner_user_id is required');
  const row = await one('update exceptions set owner_user_id = $1 where id = $2 returning *', [ownerId, req.params.id]);
  if (!row) throw new HttpError(404, 'Exception not found');
  await one(
    `insert into exception_events (exception_id, actor_user_id, actor_email, kind, note, to_value)
     values ($1,$2,$3,'owner_assigned','Owner set',$4)`,
    [req.params.id, req.user.id, req.user.email, String(ownerId)],
  );
  await logAudit(req, 'exception.owner_assigned', 'exception', req.params.id, { after: row });
  res.json({ exception: row });
}));

export default router;
