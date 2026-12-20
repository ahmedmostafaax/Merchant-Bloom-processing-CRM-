import express from 'express';
import { many, one, withTx } from '../db.js';
import { requireAuth, requireCapability, HttpError, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { assertMonthsOpen } from '../domain/periods.js';
import { can } from '../rbac.js';
import { computeTiers } from '../domain/payorder.js';
import { applyPct } from '../lib/money.js';

const router = express.Router();

function shapeVersion(v, terms, lines) {
  return { ...v, terms, lines };
}

router.get('/', requireAuth, wrap(async (req, res) => {
  const month = req.query.month ? String(req.query.month) : null;
  const staff = req.user.role === 'OWNER' || req.user.role === 'EDITOR';
  if (!staff) {
    // A partner sees the versions that pay it, with its own amount and nothing about the rest.
    const params = [req.user.partner_id];
    let mf = '';
    if (month) { params.push(month); mf = `and v.month = $${params.length}`; }
    const rows = await many(
      `select v.id, v.month, v.version, v.status, v.effective_from, v.effective_to, v.published_at,
              (select coalesce(sum(l.partner_cents),0)::bigint from pay_order_lines l
                where l.pay_order_version_id = v.id and l.partner_id = $1) as my_cents
         from pay_order_versions v
        where exists (select 1 from pay_order_lines l where l.pay_order_version_id = v.id and l.partner_id = $1) ${mf}
        order by v.month desc, v.version desc limit 100`,
      params,
    );
    return res.json({ versions: rows });
  }
  const params = [];
  let filter = '';
  if (month) { params.push(month); filter = `where v.month = $${params.length}`; }
  const rows = await many(
    `select v.*, u.email as created_by_email from pay_order_versions v
       left join users u on u.id = v.created_by ${filter}
      order by v.month desc, v.version desc limit 100`,
    params,
  );
  res.json({ versions: rows });
}));

// Pure calculator: proves the 40% then 25% of balance example (400 / 150 / 450 on 1000).
router.post('/preview', requireAuth, wrap(async (req, res) => {
  const b = req.body || {};
  const gross = Number(b.gross_cents);
  if (!Number.isFinite(gross)) throw new HttpError(400, 'gross_cents is required');
  const tiers = (b.tiers || []).map((t, i) => ({ ...t, seq: t.seq ?? i + 1 }));
  for (const t of tiers) {
    if (!['GROSS', 'BALANCE'].includes(t.basis)) throw new HttpError(400, 'tier basis must be GROSS or BALANCE');
    if (!Number.isFinite(Number(t.pct))) throw new HttpError(400, 'tier pct must be a number');
  }
  res.json(computeTiers(gross, tiers));
}));

router.get('/:id', requireAuth, wrap(async (req, res) => {
  const v = await one('select * from pay_order_versions where id = $1', [req.params.id]);
  if (!v) throw new HttpError(404, 'Pay order version not found');
  const staff = req.user.role === 'OWNER' || req.user.role === 'EDITOR';
  if (!staff) {
    const mine = await one(
      `select coalesce(sum(partner_cents),0)::bigint as cents, count(*)::int as n
         from pay_order_lines where pay_order_version_id = $1 and partner_id = $2`,
      [v.id, req.user.partner_id],
    );
    if (!mine.n) throw new HttpError(404, 'Pay order version not found');
    const lines = await many(
      `select l.id, l.gross_cents, l.partner_cents, l.note, r.month, r.processor, r.mid, r.source_line_id, r.kind, r.reason
         from pay_order_lines l left join residual_lines r on r.id = l.residual_line_id
        where l.pay_order_version_id = $1 and l.partner_id = $2
        order by r.processor, r.mid, r.source_line_id`,
      [v.id, req.user.partner_id],
    );
    return res.json({
      id: v.id, month: v.month, version: v.version, status: v.status,
      effective_from: v.effective_from, effective_to: v.effective_to,
      partner_total_cents: Number(mine.cents), terms: [], lines,
    });
  }
  const terms = await many(
    `select t.seq, t.basis, t.pct, p.id as partner_id, p.name as partner_name
       from pay_order_terms t join partners p on p.id = t.partner_id
      where t.pay_order_version_id = $1 order by t.seq`, [req.params.id],
  );
  const lines = await many(
    `select l.id, l.gross_cents, l.partner_cents, l.house_cents, l.note, r.month, r.processor, r.mid, r.source_line_id, r.kind, r.reason
       from pay_order_lines l left join residual_lines r on r.id = l.residual_line_id
      where l.pay_order_version_id = $1 order by r.processor, r.mid, r.source_line_id`, [req.params.id],
  );
  res.json(shapeVersion(v, terms, lines));
}));

/**
 * Build a new draft version for a month from the posted residual lines.
 * Tier 1 uses each account's assignment split (GROSS); further tiers use the supplied
 * BALANCE/GROSS rules. Previous versions are never edited.
 */
router.post('/', requireAuth, requireCapability(can.publishPayOrders, 'Only the owner can build pay orders'), wrap(async (req, res) => {
  const month = String(req.body?.month || '');
  if (!/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, 'month must look like 2026-11');
  await assertMonthsOpen([month]);
  const extraTiers = (req.body?.tiers || []).map((t, i) => ({ ...t, seq: i + 2 }));

  const result = await withTx(async (tx) => {
    // One builder per month at a time: two instances building at once would both read the same
    // highest version and race for the same number.
    await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`payorder:${month}`]);
    const monthStart = `${month}-01`;
    const info = await tx.query(
      `select date_trunc('month', $1::date)::date as start,
              (date_trunc('month', $1::date) + interval '1 month - 1 day')::date as finish,
              extract(day from (date_trunc('month', $1::date) + interval '1 month - 1 day'))::int as days`,
      [monthStart],
    );
    const { start: mStart, finish: mEnd, days: daysInMonth } = info.rows[0];

    const lines = await tx.query(
      `select r.id, r.processing_account_id, r.processor, r.mid, r.net_cents, r.kind, r.source_line_id
         from residual_lines r where r.month = $1
        order by r.processor, r.mid, r.source_line_id`, [month],
    );
    if (!lines.rows.length) throw new HttpError(400, `No residual lines posted for ${month}`);

    // Every assignment that overlapped the month, so a mid-month change is priced by the days each
    // partner actually held the account rather than by whatever is in force today.
    const assigns = await tx.query(
      `select a.processing_account_id, a.partner_id, a.split_pct, a.effective_from, a.effective_to, p.name as partner_name
         from assignments a join partners p on p.id = a.partner_id
        where a.effective_from <= $1::date and (a.effective_to is null or a.effective_to >= $2::date)
        order by a.effective_from`,
      [mEnd, mStart],
    );

    const maxV = await tx.query('select coalesce(max(version),0)::int as v from pay_order_versions where month = $1', [month]);
    const version = maxV.rows[0].v + 1;

    const prorate = (cents, days) => {
      const sign = cents < 0 ? -1 : 1;
      const abs = Math.abs(cents);
      return sign * Math.floor((abs * days + Math.floor(daysInMonth / 2)) / daysInMonth);
    };

    let basisTotal = 0; let partnerTotal = 0; let houseTotal = 0;
    const rows = [];
    const terms = new Map();

    for (const l of lines.rows) {
      const gross = Number(l.net_cents);
      basisTotal += gross;

      const mine = assigns.rows.filter((a) => a.processing_account_id === l.processing_account_id);
      const components = mine.map((a) => {
        const from = String(a.effective_from).slice(0, 10) > String(mStart).slice(0, 10) ? String(a.effective_from).slice(0, 10) : String(mStart).slice(0, 10);
        const to = a.effective_to && String(a.effective_to).slice(0, 10) < String(mEnd).slice(0, 10) ? String(a.effective_to).slice(0, 10) : String(mEnd).slice(0, 10);
        const days = Math.max(0, Math.round((new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000) + 1);
        const full = applyPct(gross, Number(a.split_pct));
        const cents = days >= daysInMonth ? full : prorate(full, days);
        return { partner_id: a.partner_id, pct: Number(a.split_pct), days, cents };
      }).filter((c) => c.days > 0 && c.cents !== 0 || (c.days > 0 && c.pct > 0));

      let partnerCents = components.reduce((acc, c) => acc + c.cents, 0);
      let balance = gross - partnerCents;

      for (const t of extraTiers) {
        const base = t.basis === 'BALANCE' ? balance : gross;
        const cents = applyPct(base, Number(t.pct));
        components.push({ partner_id: t.partner_id, pct: Number(t.pct), days: daysInMonth, cents, extra: true });
        partnerCents += cents;
        balance -= cents;
      }

      partnerTotal += partnerCents;
      houseTotal += balance;

      for (const c of components) {
        terms.set(`${c.partner_id}:${c.pct}`, { partner_id: c.partner_id, pct: c.pct, basis: c.extra ? 'BALANCE' : 'GROSS' });
      }

      if (components.length <= 1) {
        rows.push({
          residual_line_id: l.id,
          partner_id: components[0] ? components[0].partner_id : null,
          gross,
          partner_cents: partnerCents,
          house_cents: balance,
          note: l.kind === 'adjustment' ? 'linked adjustment' : null,
        });
      } else {
        // Split the line: one row per partner component, then the house remainder.
        for (const c of components) {
          const share = c.days >= daysInMonth ? 'whole month' : `${c.days} of ${daysInMonth} days`;
          rows.push({
            residual_line_id: l.id,
            partner_id: c.partner_id,
            gross: 0,
            partner_cents: c.cents,
            house_cents: 0,
            note: `prorated: ${c.pct}% for ${share}`,
          });
        }
        if (balance !== 0) {
          rows.push({
            residual_line_id: l.id, partner_id: null, gross: 0, partner_cents: 0, house_cents: balance,
            note: 'house share after proration',
          });
        }
      }
    }

    const v = await tx.query(
      `insert into pay_order_versions (month, version, status, basis_total_cents, partner_total_cents, house_total_cents, created_by)
       values ($1,$2,'draft',$3,$4,$5,$6) returning *`,
      [month, version, basisTotal, partnerTotal, houseTotal, req.user.id],
    );
    const versionId = v.rows[0].id;

    let seq = 1;
    for (const t of terms.values()) {
      await tx.query(
        `insert into pay_order_terms (pay_order_version_id, seq, partner_id, basis, pct) values ($1,$2,$3,$4,$5)
         on conflict do nothing`,
        [versionId, seq, t.partner_id, t.basis, t.pct],
      );
      seq += 1;
    }
    for (const r of rows) {
      await tx.query(
        `insert into pay_order_lines (pay_order_version_id, residual_line_id, partner_id, seq, gross_cents, partner_cents, house_cents, note)
         values ($1,$2,$3,1,$4,$5,$6,$7)`,
        [versionId, r.residual_line_id, r.partner_id, r.gross, r.partner_cents, r.house_cents, r.note],
      );
    }
    return v.rows[0];
  });

  await logAudit(req, 'pay_order.created', 'pay_order_version', result.id, { after: result });
  res.status(201).json({ version: result });
}));

router.post('/:id/publish', requireAuth, requireCapability(can.publishPayOrders, 'Only the owner can publish pay orders'), wrap(async (req, res) => {
  const result = await withTx(async (tx) => {
    const cur = await tx.query('select * from pay_order_versions where id = $1 for update', [req.params.id]);
    const v = cur.rows[0];
    if (!v) throw new HttpError(404, 'Pay order version not found');
    if (v.status !== 'draft') throw new HttpError(400, `Version is already ${v.status}`);
    // One publisher per month at a time. Two different drafts published at the same instant would
    // each supersede the current order and each mark themselves published, leaving two.
    await tx.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`payorder:${v.month}`]);
    // Publishing into a month that has already paid out would rewrite a closed record.
    const locked = await tx.query('select 1 from payouts where month = $1 limit 1', [v.month]);
    if (locked.rows[0]) throw new HttpError(409, `Month ${v.month} is locked: a payout has already been released for it`);
    await tx.query(
      `update pay_order_versions set status = 'superseded', effective_to = current_date - 1
        where month = $1 and status = 'published'`, [v.month],
    );
    const updated = await tx.query(
      `update pay_order_versions set status = 'published', published_by = $1, published_at = now(), effective_from = current_date
        where id = $2 returning *`, [req.user.id, req.params.id],
    );
    return { before: v, after: updated.rows[0] };
  });
  await logAudit(req, 'pay_order.published', 'pay_order_version', req.params.id, { before: result.before, after: result.after });
  res.json(result);
}));

export default router;
