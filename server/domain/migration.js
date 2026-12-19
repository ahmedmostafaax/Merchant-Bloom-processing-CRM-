import { withTx, one, many } from '../db.js';
import { parseCsv, requireColumns } from '../lib/csv.js';
import { parseMoneyToCents } from '../lib/money.js';
import { HttpError } from '../http.js';
import crypto from 'node:crypto';

const TRACKER_COLUMNS = ['business', 'processor', 'mid'];

function hashOf(rows) {
  const lines = rows.map((r) => TRACKER_COLUMNS.map((c) => r[c] || '').join('|')).sort();
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** Stage a copy of the old tracker. Nothing is written to the merchant book until commit. */
export async function stageTracker(user, { processor, filename, csv }) {
  const parsed = parseCsv(csv);
  requireColumns(parsed, TRACKER_COLUMNS);
  const hash = hashOf(parsed.rows);

  return withTx(async (tx) => {
    const dup = await tx.query(
      `select id from migration_runs where content_hash = $1 and status in ('staged','validated','committed') limit 1`, [hash],
    );
    if (dup.rows[0]) {
      throw new HttpError(409, `This tracker copy was already staged as run ${dup.rows[0].id}`);
    }
    const run = await tx.query(
      `insert into migration_runs (source_processor, tracker_filename, content_hash, status, created_by)
       values ($1,$2,$3,'staged',$4) returning *`,
      [processor, filename, hash, user.id],
    );
    const runId = run.rows[0].id;

    let newRows = 0; let matched = 0; let unmatched = 0;
    for (let i = 0; i < parsed.rows.length; i += 1) {
      const row = parsed.rows[i];
      const rowNo = parsed.rowNumbers[i];
      const mid = (row.mid || '').trim();
      const proc = (row.processor || processor || '').trim();
      const business = (row.business || '').trim();
      const partnerCode = (row.partner || '').trim().toUpperCase();
      const split = row.split_pct === '' || row.split_pct === undefined ? null : Number(row.split_pct);

      const problems = [];
      if (!business) problems.push('business name missing');
      if (!/^\d+$/.test(mid)) problems.push('MID is not digits');
      if (split !== null && (!Number.isFinite(split) || split < 0 || split > 100)) problems.push('split is not a percentage');

      let partnerId = null;
      if (partnerCode) {
        const p = await tx.query('select id from partners where code = $1', [partnerCode]);
        if (!p.rows[0]) problems.push(`unknown partner code ${partnerCode}`);
        else partnerId = p.rows[0].id;
      }

      const existing = proc && /^\d+$/.test(mid)
        ? await tx.query('select id from processing_accounts where processor = $1 and mid = $2', [proc, mid])
        : { rows: [] };

      let status = 'new';
      let message = problems.join('; ') || null;
      if (problems.length) { status = 'unmatched'; unmatched += 1; }
      else if (existing.rows[0]) { status = 'matched'; matched += 1; }
      else newRows += 1;

      await tx.query(
        `insert into migration_rows (run_id, row_no, raw, normalized, matched_account_id, match_status, message)
         values ($1,$2,$3,$4,$5,$6,$7)`,
        [runId, rowNo, row, JSON.stringify({
          business, legal_owner: row.legal_owner || null, contact_name: row.contact_name || null,
          contact_email: row.contact_email || null, location: row.location || null, processor: proc, mid,
          partner_id: partnerId, split_pct: split, status: row.status || null, opened_on: row.opened_on || null,
        }), existing.rows[0]?.id || null, status, message],
      );
    }

    const totals = { rows: parsed.rows.length, new: newRows, matched, unmatched };
    const updated = await tx.query(
      `update migration_runs set totals = $1 where id = $2 returning *`, [JSON.stringify(totals), runId],
    );
    return { run: updated.rows[0], totals };
  });
}

export async function validateRun(runId) {
  return withTx(async (tx) => {
    const run = await tx.query('select * from migration_runs where id = $1 for update', [runId]);
    const r = run.rows[0];
    if (!r) throw new HttpError(404, 'Migration run not found');
    if (!['staged', 'validated'].includes(r.status)) throw new HttpError(400, `Run is ${r.status}`);

    const counts = await tx.query(
      `select match_status, count(*)::int as n from migration_rows where run_id = $1 group by match_status`, [runId],
    );
    const totals = Object.fromEntries(counts.rows.map((x) => [x.match_status, x.n]));
    const source = await tx.query(
      `select count(*)::int as n, count(distinct normalized->>'mid')::int as mids from migration_rows where run_id = $1`, [runId],
    );
    const system = await tx.query(
      `select count(*)::int as n from processing_accounts where processor = $1`, [r.source_processor],
    );

    const payload = {
      rows: source.rows[0].n,
      distinct_mids: source.rows[0].mids,
      new: totals.new || 0,
      matched: totals.matched || 0,
      unmatched: totals.unmatched || 0,
      conflict: totals.conflict || 0,
      system_accounts_before: system.rows[0].n,
    };
    const updated = await tx.query(
      `update migration_runs set totals = $1, status = 'validated' where id = $2 returning *`,
      [JSON.stringify(payload), runId],
    );
    return { run: updated.rows[0], totals: payload };
  });
}

/**
 * A shadow close compares one month between the old tracker and this system before the tracker is
 * replaced. Two clean shadow closes are required before commit.
 */
export async function shadowClose(user, runId, { month, sourceTotalUsd, note }) {
  if (!/^\d{4}-\d{2}$/.test(String(month || ''))) throw new HttpError(400, 'month must look like 2026-11');
  const sourceCents = parseMoneyToCents(sourceTotalUsd);
  if (sourceCents === null) throw new HttpError(400, 'source_total_usd must be a decimal amount');

  return withTx(async (tx) => {
    const run = await tx.query('select * from migration_runs where id = $1', [runId]);
    const r = run.rows[0];
    if (!r) throw new HttpError(404, 'Migration run not found');
    if (!['staged', 'validated'].includes(r.status)) throw new HttpError(400, `Run is ${r.status}`);
    const system = await tx.query(
      `select coalesce(sum(net_cents),0)::bigint as total from residual_lines where month = $1`,
      [month],
    );
    const systemCents = Number(system.rows[0].total);
    const delta = systemCents - sourceCents;
    const sc = await tx.query(
      `insert into shadow_closes (run_id, month, source_total_cents, system_total_cents, delta_cents, note, created_by)
       values ($1,$2,$3,$4,$5,$6,$7) returning *`,
      [runId, month, sourceCents, systemCents, delta, note || null, user.id],
    );
    return { shadow_close: sc.rows[0], closes: (await tx.query('select count(*)::int as n from shadow_closes where run_id = $1', [runId])).rows[0].n };
  });
}

/** Commit the staged rows into the merchant book. Requires validation and two shadow closes. */
export async function commitRun(user, runId) {
  return withTx(async (tx) => {
    const run = await tx.query('select * from migration_runs where id = $1 for update', [runId]);
    const r = run.rows[0];
    if (!r) throw new HttpError(404, 'Migration run not found');
    if (r.status === 'committed') return { run: r, already: true };
    if (r.status !== 'validated') throw new HttpError(400, 'Validate the run first');
    const closes = await tx.query('select count(*)::int as n from shadow_closes where run_id = $1', [runId]);
    if (closes.rows[0].n < 2) throw new HttpError(400, 'Two shadow closes are required before the tracker is replaced');

    const rows = await tx.query(
      `select * from migration_rows where run_id = $1 and match_status = 'new' order by row_no`, [runId],
    );
    let created = 0;
    for (const row of rows.rows) {
      const n = row.normalized;
      let biz = await tx.query('select id from businesses where legal_name = $1', [n.business]);
      let businessId;
      if (biz.rows[0]) businessId = biz.rows[0].id;
      else {
        let ownerId = null;
        if (n.legal_owner) {
          const o = await tx.query('insert into legal_owners (name) values ($1) returning id', [n.legal_owner]);
          ownerId = o.rows[0].id;
        }
        const b = await tx.query(
          `insert into businesses (legal_name, legal_owner_id, status) values ($1,$2,'active') returning id`,
          [n.business, ownerId],
        );
        businessId = b.rows[0].id;
        if (ownerId) await tx.query('insert into business_owners (business_id, legal_owner_id, is_primary) values ($1,$2,true)', [businessId, ownerId]);
      }
      let locationId = null;
      if (n.location) {
        const l = await tx.query(
          `insert into locations (business_id, name) values ($1,$2) on conflict (business_id, name) do nothing returning id`,
          [businessId, n.location],
        );
        locationId = l.rows[0]?.id || (await tx.query('select id from locations where business_id = $1 and name = $2', [businessId, n.location])).rows[0]?.id || null;
      }
      if (n.contact_name) {
        await tx.query(`insert into contacts (business_id, name, email) values ($1,$2,$3)`,
          [businessId, n.contact_name, n.contact_email || null]);
      }
      const acc = await tx.query(
        `insert into processing_accounts (business_id, location_id, processor, mid, status, opened_on)
         values ($1,$2,$3,$4,$5,$6) returning id`,
        [businessId, locationId, n.processor || r.source_processor, n.mid,
          n.status && ['pending', 'active', 'closed'].includes(n.status) ? n.status : 'active', n.opened_on || null],
      );
      if (n.partner_id && n.split_pct !== null) {
        await tx.query(
          `insert into assignments (processing_account_id, partner_id, split_pct, effective_from, source, created_by)
           values ($1,$2,$3,coalesce($4::date, current_date),'migration',$5)`,
          [acc.rows[0].id, n.partner_id, n.split_pct, n.opened_on || null, user.id],
        );
      }
      await tx.query('update migration_rows set created_account_id = $1 where id = $2', [acc.rows[0].id, row.id]);
      created += 1;
    }

    const updated = await tx.query(
      `update migration_runs set status = 'committed', committed_at = now() where id = $1 returning *`, [runId],
    );
    return { run: updated.rows[0], created };
  });
}

/** Undo a committed run: only accounts it created, and only while nothing has been posted to them. */
export async function rollbackRun(user, runId) {
  return withTx(async (tx) => {
    const run = await tx.query('select * from migration_runs where id = $1 for update', [runId]);
    const r = run.rows[0];
    if (!r) throw new HttpError(404, 'Migration run not found');
    if (r.status !== 'committed') throw new HttpError(400, `Run is ${r.status}; nothing to roll back`);
    const used = await tx.query(
      `select count(*)::int as n from residual_lines rl
         join migration_rows mr on mr.created_account_id = rl.processing_account_id
        where mr.run_id = $1`, [runId],
    );
    if (used.rows[0].n > 0) {
      throw new HttpError(409, 'Money has been posted to accounts this run created; reverse those lines before rolling back');
    }
    const createdIds = (await tx.query(
      `select created_account_id from migration_rows where run_id = $1 and created_account_id is not null`, [runId],
    )).rows.map((r) => r.created_account_id);
    await tx.query('update migration_rows set created_account_id = null where run_id = $1', [runId]);
    const removed = createdIds.length
      ? await tx.query('delete from processing_accounts where id = any($1::uuid[])', [createdIds])
      : { rowCount: 0 };
    const updated = await tx.query(
      `update migration_runs set status = 'rolled_back', rolled_back_at = now() where id = $1 returning *`, [runId],
    );
    return { run: updated.rows[0], removed: removed.rowCount };
  });
}
