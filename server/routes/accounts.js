import express from 'express';
import { one, many, withTx } from '../db.js';
import { HttpError, requireAuth, requireCapability, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { assertMonthsOpen } from '../domain/periods.js';
import { csvRow } from '../lib/csv.js';
import {
  accountVisibilitySql, accountFieldsFor, pick, can, isStaff,
} from '../rbac.js';

const router = express.Router();

const ACCOUNT_SELECT = `
  select pa.id, pa.business_id, pa.location_id, pa.processor, pa.mid, pa.status,
         pa.opened_on, pa.closed_on, pa.house_approved, pa.notes, pa.created_at,
         coalesce(b.dba_name, b.legal_name) as business_name, b.legal_name,
         l.name as location_name, l.city, l.region,
         p.name as partner_name, p.code as partner_code,
         a.split_pct, a.id as assignment_id, a.effective_from
    from processing_accounts pa
    join businesses b on b.id = pa.business_id
    left join locations l on l.id = pa.location_id
    left join assignments a on a.processing_account_id = pa.id and a.effective_to is null
    left join partners p on p.id = a.partner_id
`;

function shapeAccount(user, row) {
  const fields = accountFieldsFor(user);
  const out = pick(row, fields);
  for (const k of Object.keys(out)) {
    if (out[k] instanceof Date) out[k] = out[k].toISOString();
  }
  return out;
}

export async function getAccountForUser(user, id) {
  const params = [];
  const vis = accountVisibilitySql(user, params, 'pa');
  params.push(id);
  const row = await one(`${ACCOUNT_SELECT} where pa.id = $${params.length} and ${vis}`, params);
  return row;
}

router.get('/', requireAuth, wrap(async (req, res) => {
  const params = [];
  const vis = accountVisibilitySql(req.user, params, 'pa');
  const where = [vis];

  const q = String(req.query.q || '').trim();
  if (q) {
    params.push(`%${q}%`);
    const i = params.length;
    where.push(`(pa.mid ilike $${i} or pa.processor ilike $${i} or coalesce(b.dba_name, b.legal_name) ilike $${i}
                 or coalesce(l.name,'') ilike $${i} or coalesce(p.name,'') ilike $${i})`);
  }
  if (req.query.processor) {
    params.push(String(req.query.processor));
    where.push(`pa.processor = $${params.length}`);
  }
  if (req.query.status) {
    params.push(String(req.query.status));
    where.push(`pa.status = $${params.length}`);
  }
  if (req.query.partner_id) {
    params.push(String(req.query.partner_id));
    where.push(`a.partner_id = $${params.length}`);
  }
  if (req.query.unassigned === 'true') where.push('a.id is null');

  const limit = Math.min(Number(req.query.limit) || 100, 500);
  params.push(limit);
  const rows = await many(`${ACCOUNT_SELECT} where ${where.join(' and ')} order by business_name, l.name, pa.mid limit $${params.length}`, params);
  res.json({ accounts: rows.map((r) => shapeAccount(req.user, r)), count: rows.length });
}));

router.get('/export.csv', requireAuth, requireCapability(can.exportRaw, 'Your role cannot export raw account data'), wrap(async (req, res) => {
  const params = [];
  const vis = accountVisibilitySql(req.user, params, 'pa');
  const rows = await many(`${ACCOUNT_SELECT} where ${vis} order by business_name, l.name, pa.mid`, params);
  const header = ['processor', 'mid', 'business', 'location', 'partner', 'split_pct', 'status', 'house_approved'];
  const lines = [csvRow(header)];
  for (const r of rows) {
    const shaped = shapeAccount(req.user, r);
    lines.push(csvRow([
      shaped.processor ?? '', shaped.mid ?? '', shaped.business_name ?? '', shaped.location_name ?? '',
      shaped.partner_name ?? '', shaped.split_pct ?? '', shaped.status ?? '', shaped.house_approved ?? '',
    ]));
  }
  await logAudit(req, 'accounts.export', 'processing_account', null, { note: `${rows.length} rows` });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="accounts-export.csv"');
  res.send(lines.join('\n'));
}));

router.get('/:id', requireAuth, wrap(async (req, res) => {
  const row = await getAccountForUser(req.user, req.params.id);
  if (!row) throw new HttpError(404, 'Account not found');
  const account = shapeAccount(req.user, row);

  const history = await many(
    `select a.id, a.split_pct, a.effective_from, a.effective_to, a.source, p.name as partner_name, p.code as partner_code
       from assignments a join partners p on p.id = a.partner_id
      where a.processing_account_id = $1 order by a.effective_from desc, a.created_at desc`,
    [req.params.id],
  );
  const terminals = await many(
    'select id, serial, model, status, installed_on, returned_on from terminals where processing_account_id = $1 order by created_at',
    [req.params.id],
  );

  const out = { account, assignment_history: history, terminals };
  if (isStaff(req.user)) {
    out.business = await one(
      `select b.id, b.legal_name, b.dba_name, b.status, b.created_at, lo.name as legal_owner, lo.entity_type, lo.tax_id_last4
         from businesses b left join legal_owners lo on lo.id = b.legal_owner_id where b.id = $1`,
      [row.business_id],
    );
    out.contacts = await many('select id, name, role, email, phone from contacts where business_id = $1 order by created_at', [row.business_id]);
    out.locations = await many('select id, name, line1, city, region, postal_code from locations where business_id = $1 order by name', [row.business_id]);
  }
  res.json(out);
}));

router.post('/', requireAuth, requireCapability(can.writeAccounts, 'Only the owner or an editor can add merchants'), wrap(async (req, res) => {
  const b = req.body || {};
  const processor = String(b.processor || '').trim();
  const mid = String(b.mid || '').trim();
  if (!processor) throw new HttpError(400, 'processor is required');
  if (!/^\d+$/.test(mid)) throw new HttpError(400, 'MID must be digits only and is stored as text (leading zeros are kept)');
  if (!b.business_id && !String(b.business_name || '').trim()) {
    throw new HttpError(400, 'business_id or business_name is required');
  }

  const created = await withTx(async (tx) => {
    let businessId = b.business_id || null;
    let locationId = b.location_id || null;

    // An editor can enter a brand new merchant in one step: business (+ legal owner) and location.
    if (!businessId) {
      let ownerId = null;
      if (String(b.legal_owner_name || '').trim()) {
        const owner = await tx.query(
          `insert into legal_owners (name, entity_type) values ($1,$2) returning id`,
          [String(b.legal_owner_name).trim(), b.entity_type || 'LLC'],
        );
        ownerId = owner.rows[0].id;
      }
      const biz = await tx.query(
        `insert into businesses (legal_name, dba_name, legal_owner_id, status) values ($1,$2,$3,$4) returning id`,
        [String(b.business_name).trim(), b.dba_name || null, ownerId, b.status || 'active'],
      );
      businessId = biz.rows[0].id;
      if (ownerId) {
        await tx.query(
          `insert into business_owners (business_id, legal_owner_id, is_primary, since) values ($1,$2,true,current_date)`,
          [businessId, ownerId],
        );
      }
    }
    if (!locationId && String(b.location_name || '').trim()) {
      const loc = await tx.query(
        `insert into locations (business_id, name, city, region) values ($1,$2,$3,$4)
         on conflict (business_id, name) do update set name = excluded.name returning id`,
        [businessId, String(b.location_name).trim(), b.city || null, b.region || null],
      );
      locationId = loc.rows[0].id;
    }

    const r = await tx.query(
      `insert into processing_accounts (business_id, location_id, processor, mid, status, opened_on, house_approved, notes)
       values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
      [businessId, locationId, processor, mid, b.account_status || 'pending', b.opened_on || null,
        Boolean(b.house_approved), b.notes || null],
    );
    const account = r.rows[0];
    if (b.assignment?.partner_id) {
      await tx.query(
        `insert into assignments (processing_account_id, partner_id, split_pct, effective_from, source, created_by)
         values ($1,$2,$3,$4,'manual',$5)`,
        [account.id, b.assignment.partner_id, b.assignment.split_pct ?? 0,
          b.assignment.effective_from || new Date().toISOString().slice(0, 10), req.user.id],
      );
    }
    return account;
  });
  await logAudit(req, 'account.created', 'processing_account', created.id, { after: created });
  res.status(201).json({ account: created });
}));

router.patch('/:id', requireAuth, requireCapability(can.writeAccounts, 'Only the owner or an editor can change merchants'), wrap(async (req, res) => {
  const existing = await getAccountForUser(req.user, req.params.id);
  if (!existing) throw new HttpError(404, 'Account not found');
  const b = req.body || {};
  const allowed = ['location_id', 'processor', 'mid', 'status', 'opened_on', 'closed_on', 'house_approved', 'notes'];
  const sets = [];
  const params = [];
  for (const k of allowed) {
    if (k in b) {
      if (k === 'mid' && !/^\d+$/.test(String(b[k]))) throw new HttpError(400, 'MID must be digits only');
      params.push(b[k]);
      sets.push(`${k} = $${params.length}`);
    }
  }
  if (!sets.length) throw new HttpError(400, 'Nothing to update');
  params.push(req.params.id);
  const updated = await one(`update processing_accounts set ${sets.join(', ')} where id = $${params.length} returning *`, params);
  await logAudit(req, 'account.updated', 'processing_account', req.params.id, { before: existing, after: updated });
  res.json({ account: updated });
}));

// Assignment (partner + split) with effective dates. Closing the previous term keeps history.
router.post('/:id/assignments', requireAuth, requireCapability((u) => u.role === 'OWNER', 'Only the owner can set partner assignments'), wrap(async (req, res) => {
  const existing = await getAccountForUser(req.user, req.params.id);
  if (!existing) throw new HttpError(404, 'Account not found');
  const b = req.body || {};
  const partnerId = String(b.partner_id || '');
  const split = Number(b.split_pct);
  const from = String(b.effective_from || new Date().toISOString().slice(0, 10));
  if (!partnerId) throw new HttpError(400, 'partner_id is required');
  if (!Number.isFinite(split) || split < 0 || split > 100) throw new HttpError(400, 'split_pct must be between 0 and 100');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) throw new HttpError(400, 'effective_from must look like 2026-11-01');
  // A month that has been paid out is closed: an assignment cannot be moved into it after the fact.
  await assertMonthsOpen([from.slice(0, 7)]);

  const result = await withTx(async (tx) => {
    const open = await tx.query(
      'select id, partner_id, split_pct, effective_from from assignments where processing_account_id = $1 and effective_to is null',
      [req.params.id],
    );
    if (open.rows[0]) {
      const priorFrom = open.rows[0].effective_from instanceof Date
        ? open.rows[0].effective_from.toISOString().slice(0, 10)
        : String(open.rows[0].effective_from).slice(0, 10);
      if (from <= priorFrom) {
        throw new HttpError(400, `A change must start after the current term began (${priorFrom}); history is never rewritten`);
      }
      await tx.query(
        `update assignments set effective_to = ($1::date - interval '1 day')::date where id = $2`,
        [from, open.rows[0].id],
      );
    }
    const r = await tx.query(
      `insert into assignments (processing_account_id, partner_id, split_pct, effective_from, source, created_by)
       values ($1,$2,$3,$4,'manual',$5) returning *`,
      [req.params.id, partnerId, split, from, req.user.id],
    );
    return { previous: open.rows[0] || null, assignment: r.rows[0] };
  });
  await logAudit(req, 'assignment.changed', 'processing_account', req.params.id, {
    before: result.previous, after: result.assignment,
  });
  res.status(201).json(result);
}));

export default router;
