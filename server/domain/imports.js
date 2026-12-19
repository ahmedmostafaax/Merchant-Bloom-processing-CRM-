import crypto from 'node:crypto';
import { withTx, one, many } from '../db.js';
import { parseCsv, requireColumns } from '../lib/csv.js';
import { parseMoneyToCents } from '../lib/money.js';
import { HttpError } from '../http.js';
import { assertMonthsOpen } from './periods.js';

export function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** Canonical form of a file's rows, so a reordered copy of the same file hashes the same. */
function canonicalHash(rows, keyFn) {
  const lines = rows.map((r) => keyFn(r)).sort();
  return sha256(lines.join('\n'));
}

async function upsertException(tx, { type, processor, mid, month, accountId, partnerId, importRowId, amountCents, ownerUserId, note, actorEmail }) {
  const existing = await tx.query(
    `select id from exceptions
      where status = 'open' and type = $1 and coalesce(processor,'') = coalesce($2,'')
        and coalesce(mid,'') = coalesce($3,'')`,
    [type, processor ?? null, mid ?? null],
  );
  if (existing.rows[0]) {
    // A reversal never overwrites the amount of an exception that is about something else.
    const amount = amountCents === null || amountCents === undefined ? 0 : Number(amountCents);
    await tx.query(
      `update exceptions set amount_cents = case when $1 < 0 then amount_cents else $1 end,
              import_row_id = coalesce($2, import_row_id),
              month = coalesce($5, month), note = coalesce($3, note)
        where id = $4`,
      [amount, importRowId ?? null, note ?? null, existing.rows[0].id, month ?? null],
    );
    return existing.rows[0].id;
  }
  const r = await tx.query(
    `insert into exceptions (type, processor, mid, month, processing_account_id, partner_id, import_row_id, amount_cents, owner_user_id, note)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
    [type, processor ?? null, mid ?? null, month ?? null, accountId ?? null, partnerId ?? null,
      importRowId ?? null, amountCents ?? 0, ownerUserId ?? null, note ?? null],
  );
  await tx.query(
    `insert into exception_events (exception_id, actor_email, kind, note) values ($1,$2,'created',$3)`,
    [r.rows[0].id, actorEmail || null, note || null],
  );
  return r.rows[0].id;
}

async function getOrCreateBusiness(tx, name) {
  const found = await tx.query('select id from businesses where legal_name = $1', [name]);
  if (found.rows[0]) return found.rows[0].id;
  const anyBusiness = await tx.query('select id from businesses order by created_at limit 1');
  if (!name && anyBusiness.rows[0]) return anyBusiness.rows[0].id;
  const created = await tx.query('insert into businesses (legal_name, dba_name, status) values ($1,$1,$2) returning id',
    [name || 'Imported portfolio (synthetic)', 'active']);
  return created.rows[0].id;
}

async function getOrCreateLocation(tx, businessId, name) {
  const clean = (name || 'Main').trim();
  const found = await tx.query('select id from locations where business_id = $1 and name = $2', [businessId, clean]);
  if (found.rows[0]) return found.rows[0].id;
  const created = await tx.query('insert into locations (business_id, name) values ($1,$2) returning id', [businessId, clean]);
  return created.rows[0].id;
}

// ---------------------------------------------------------------------------
// 00_accounts.csv - processor, mid, location, partner, split_pct, house_approved
// ---------------------------------------------------------------------------

export async function importAccounts(user, { filename, csv }) {
  const parsed = parseCsv(csv);
  requireColumns(parsed, ['processor', 'mid', 'location', 'partner', 'split_pct', 'house_approved']);

  const hash = canonicalHash(parsed.rows, (r) => [r.processor, r.mid, r.location, r.partner, r.split_pct, r.house_approved].join('|'));

  return withTx(async (tx) => {
    const dup = await tx.query(
      `select id from import_batches where kind = 'accounts' and content_hash = $1 and status = 'posted' limit 1`,
      [hash],
    );
    if (dup.rows[0]) {
      const batch = await tx.query(
        `insert into import_batches (kind, filename, content_hash, row_count, status, uploaded_by, note)
         values ('accounts',$1,$2,$3,'duplicate',$4,$5) returning *`,
        [filename, hash, parsed.rows.length, user.id, `Identical to an earlier import (${dup.rows[0].id}); nothing added`],
      );
      return { batch: batch.rows[0], rows: [], summary: { added: 0, duplicates: parsed.rows.length, exceptions: 0 }, duplicate_of: dup.rows[0].id };
    }

    const batch = await tx.query(
      `insert into import_batches (kind, filename, content_hash, row_count, status, uploaded_by)
       values ('accounts',$1,$2,$3,'staged',$4) returning *`,
      [filename, hash, parsed.rows.length, user.id],
    );
    const batchId = batch.rows[0].id;
    const out = [];
    let added = 0; let duplicates = 0; let exceptionCount = 0;

    for (let i = 0; i < parsed.rows.length; i += 1) {
      const row = parsed.rows[i];
      const rowNo = parsed.rowNumbers[i];
      const processor = (row.processor || '').trim();
      const mid = (row.mid || '').trim();
      const partnerCode = (row.partner || '').trim().toUpperCase();
      const houseApproved = /^(yes|y|true|1)$/i.test((row.house_approved || '').trim());
      const splitRaw = (row.split_pct || '').trim();
      const split = splitRaw === '' ? null : Number(splitRaw);

      let status = 'posted'; const messages = [];
      if (!processor || !/^\d+$/.test(mid)) {
        status = 'invalid';
        messages.push('processor and a digits-only MID are required (MIDs stay text, leading zeros kept)');
        const ir = await tx.query(
          `insert into import_rows (batch_id, row_no, line_id, raw, status, message) values ($1,$2,$3,$4,'invalid',$5) returning id`,
          [batchId, rowNo, mid || null, row, messages.join('; ')],
        );
        out.push({ row_no: rowNo, status, message: messages.join('; '), import_row_id: ir.rows[0].id });
        continue;
      }

      const businessId = await getOrCreateBusiness(tx, (row.business || '').trim());
      const locationId = await getOrCreateLocation(tx, businessId, row.location);

      const existing = await tx.query('select id from processing_accounts where processor = $1 and mid = $2', [processor, mid]);
      let accountId;
      if (existing.rows[0]) {
        accountId = existing.rows[0].id;
        status = 'duplicate';
        messages.push('account already exists');
        duplicates += 1;
        await tx.query('update processing_accounts set location_id = $1, house_approved = house_approved or $2 where id = $3',
          [locationId, houseApproved, accountId]);
      } else {
        const ins = await tx.query(
          `insert into processing_accounts (business_id, location_id, processor, mid, status, house_approved)
           values ($1,$2,$3,$4,'active',$5) returning id`,
          [businessId, locationId, processor, mid, houseApproved],
        );
        accountId = ins.rows[0].id;
        added += 1;
      }

      const ir = await tx.query(
        `insert into import_rows (batch_id, row_no, line_id, raw, status, message) values ($1,$2,$3,$4,$5,$6) returning id`,
        [batchId, rowNo, mid, row, status, null],
      );
      const importRowId = ir.rows[0].id;

      // Assignment + exception rules
      if (partnerCode) {
        const partner = await tx.query('select id from partners where code = $1', [partnerCode]);
        if (!partner.rows[0]) {
          await upsertException(tx, {
            type: 'MISSING_ASSIGNMENT', processor, mid, accountId, importRowId, ownerUserId: user.id,
            note: `Unknown partner code "${partnerCode}" - no assignment created`,
          });
          exceptionCount += 1;
          messages.push('unknown partner code');
        } else if (split === null || Number.isNaN(split)) {
          await upsertException(tx, {
            type: 'INVALID_SPLIT', processor, mid, accountId, partnerId: partner.rows[0].id, importRowId,
            ownerUserId: user.id, note: `Split "${splitRaw}" is not a number`,
          });
          exceptionCount += 1;
          messages.push('invalid split');
        } else if (split === null || Number.isNaN(split)) {
          await upsertException(tx, {
            type: 'INVALID_SPLIT', processor, mid, accountId, partnerId: partner.rows[0].id, importRowId,
            ownerUserId: user.id, note: `Split "${splitRaw}" is not a number`,
          });
          exceptionCount += 1;
          messages.push('invalid split');
        } else {
          // The assignment is recorded as the file states it, even at 0%. The exception below
          // is what stops money being allocated on it.
          if (split <= 0) {
            await upsertException(tx, {
              type: 'ZERO_SPLIT', processor, mid, accountId, partnerId: partner.rows[0].id, importRowId,
              ownerUserId: user.id, note: `Split is ${split}% - nothing would be paid to the partner`,
            });
            exceptionCount += 1;
            messages.push('zero split');
          }
          const open = await tx.query(
            'select id, partner_id, split_pct from assignments where processing_account_id = $1 and effective_to is null',
            [accountId],
          );
          const current = open.rows[0];
          // A merchant file is a backfill: without an explicit date the assignment is treated as
          // being in force since the start of the current year, so earlier months price correctly.
          const effFrom = (row.effective_from || '').trim() || `${new Date().getFullYear()}-01-01`;
          if (!current || current.partner_id !== partner.rows[0].id || Number(current.split_pct) !== split) {
            if (current) {
              await tx.query(`update assignments set effective_to = ($1::date - interval '1 day')::date where id = $2`,
                [effFrom, current.id]);
            }
            await tx.query(
              `insert into assignments (processing_account_id, partner_id, split_pct, effective_from, source, created_by)
               values ($1,$2,$3,$4::date,'import',$5)`,
              [accountId, partner.rows[0].id, split, effFrom, user.id],
            );
          }
        }
      } else if (!houseApproved) {
        await upsertException(tx, {
          type: 'MISSING_ASSIGNMENT', processor, mid, accountId, importRowId, ownerUserId: user.id,
          note: 'No partner in the file and the account is not house-approved',
        });
        exceptionCount += 1;
        messages.push('missing assignment');
      }

      if (messages.length) {
        await tx.query('update import_rows set message = $1 where id = $2', [messages.join('; '), importRowId]);
      }
      out.push({ row_no: rowNo, status, message: messages.join('; '), import_row_id: importRowId, account_id: accountId });
    }

    const posted = await tx.query(
      `update import_batches set status = 'posted', posted_at = now() where id = $1 returning *`, [batchId],
    );
    return { batch: posted.rows[0], rows: out, summary: { added, duplicates, exceptions: exceptionCount } };
  });
}

// ---------------------------------------------------------------------------
// Residual files. Two layouts are supported through adapters.
//   Layout A: processor, mid, month, line_id, net_usd            (USD decimals)
//   Layout B: reference, period, net_cents, account, provider    (integer cents)
// ---------------------------------------------------------------------------

export function detectResidualLayout(header) {
  const has = (c) => header.includes(c);
  if (has('processor') && has('mid') && has('month') && has('line_id') && has('net_usd')) return 'A';
  if (has('reference') && has('period') && has('net_cents') && has('account') && has('provider')) return 'B';
  throw new HttpError(400, 'Unrecognised residual file layout. Expected processor/mid/month/line_id/net_usd or reference/period/net_cents/account/provider');
}

const REASON_COLUMNS = ['kind', 'reason', 'type', 'code', 'description', 'memo', 'adjustment_reason', 'note'];

/** A reason carried by the row itself, from whichever column the file happens to offer. */
export function reasonFromRow(row) {
  for (const column of REASON_COLUMNS) {
    const value = String(row?.[column] || '').trim();
    if (value) return value;
  }
  return null;
}

export function normaliseResidualRow(layout, row) {
  if (layout === 'A') {
    const cents = parseMoneyToCents(row.net_usd);
    return {
      processor: (row.processor || '').trim(),
      mid: (row.mid || '').trim(),
      month: (row.month || '').trim(),
      lineId: (row.line_id || '').trim(),
      netCents: cents,
      amountRaw: row.net_usd,
      reason: reasonFromRow(row),
    };
  }
  const period = (row.period || '').trim();
  const month = /^\d{6}$/.test(period) ? `${period.slice(0, 4)}-${period.slice(4, 6)}` : period;
  const cents = /^-?\d+$/.test((row.net_cents || '').trim()) ? Number((row.net_cents || '').trim()) : null;
  return {
    processor: (row.provider || '').trim(),
    mid: (row.account || '').trim(),
    month,
    lineId: (row.reference || '').trim(),
    netCents: cents,
    amountRaw: row.net_cents,
    reason: reasonFromRow(row),
  };
}

export async function importResiduals(user, { filename, csv }) {
  const parsed = parseCsv(csv);
  const layout = detectResidualLayout(parsed.header);
  const normalised = parsed.rows.map((r) => normaliseResidualRow(layout, r));

  const hash = canonicalHash(normalised, (r) => [r.processor, r.mid, r.month, r.lineId, r.netCents].join('|'));
  const processors = [...new Set(normalised.map((r) => r.processor))];
  const months = [...new Set(normalised.map((r) => r.month))];

  // A month that is not a month, or a negative residual, is a broken file rather than a data decision.
  const badMonth = normalised.find((r) => !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(r.month || '').trim()));
  if (badMonth) throw new HttpError(400, `Month "${badMonth.month}" must look like 2026-11`);


  // A closed month is locked: once a payout has been released for it, no new file may change it.
  await assertMonthsOpen(months);

  return withTx(async (tx) => {
    const dup = await tx.query(
      `select id from import_batches where kind = 'residuals' and content_hash = $1 and status = 'posted' limit 1`, [hash],
    );
    if (dup.rows[0]) {
      const batch = await tx.query(
        `insert into import_batches (kind, processor, month, filename, content_hash, row_count, status, uploaded_by, note)
         values ('residuals',$1,$2,$3,$4,$5,'duplicate',$6,$7) returning *`,
        [processors.join(','), months.join(','), filename, hash, normalised.length, user.id,
          `Identical to earlier import ${dup.rows[0].id}; nothing added`],
      );
      return { batch: batch.rows[0], rows: [], summary: { posted: 0, duplicates: normalised.length, corrections: 0, exceptions: 0, gross_cents: 0 } };
    }

    const batch = await tx.query(
      `insert into import_batches (kind, processor, month, filename, content_hash, row_count, status, uploaded_by)
       values ('residuals',$1,$2,$3,$4,$5,'staged',$6) returning *`,
      [processors.join(','), months.join(','), filename, hash, normalised.length, user.id],
    );
    const batchId = batch.rows[0].id;
    const out = [];
    let posted = 0; let duplicates = 0; let corrections = 0; let exceptionCount = 0; let grossCents = 0;

    for (let i = 0; i < normalised.length; i += 1) {
      const n = normalised[i];
      const rowNo = parsed.rowNumbers[i];
      const raw = parsed.rows[i];
      const problems = [];
      if (n.netCents === null) problems.push(`amount "${n.amountRaw}" is not a valid decimal amount`);
      if (!n.lineId) problems.push('line identifier is missing');

      const ir = await tx.query(
        `insert into import_rows (batch_id, row_no, line_id, raw, status, message) values ($1,$2,$3,$4,'held',$5) returning id`,
        [batchId, rowNo, n.lineId || null, raw, problems.join('; ') || null],
      );
      const importRowId = ir.rows[0].id;

      if (problems.length) {
        out.push({ row_no: rowNo, line_id: n.lineId, status: 'invalid', message: problems.join('; '), import_row_id: importRowId });
        continue;
      }
      grossCents += n.netCents;

      const account = await tx.query(
        `select pa.id, pa.house_approved, a.id as assignment_id, a.partner_id, a.split_pct
           from processing_accounts pa
           left join assignments a on a.processing_account_id = pa.id and a.effective_to is null
          where pa.processor = $1 and pa.mid = $2`,
        [n.processor, n.mid],
      );
      const acc = account.rows[0];

      if (!acc) {
        const exId = await upsertException(tx, {
          type: 'UNKNOWN_ACCOUNT', processor: n.processor, mid: n.mid, month: n.month,
          importRowId, amountCents: n.netCents, ownerUserId: user.id,
          note: 'Residual line refers to an account that is not in the merchant book',
        });
        exceptionCount += 1;
        await tx.query(`update import_rows set status = 'held', message = $1 where id = $2`,
          [`unknown account - queued as exception ${exId}`, importRowId]);
        out.push({ row_no: rowNo, line_id: n.lineId, status: 'held', message: 'unknown account', amount_cents: n.netCents });
        continue;
      }

      // A reversal is handled before the split checks: its own reason or a line we already hold is
      // what it needs, not an assignment.
      if (Number(n.netCents) < 0) {
        const held = await tx.query(
          `select id from residual_lines where processor = $1 and mid = $2 and month = $3 and source_line_id = $4 and kind = 'original'`,
          [n.processor, n.mid, n.month, n.lineId],
        );
        const reference = n.reason || (held.rows[0] ? `matches existing line ${n.lineId}` : null);
        if (!reference) {
          // Its own queue entry every time: nothing held may disappear.
          const ex = await tx.query(
            `insert into exceptions (type, processor, mid, month, processing_account_id, import_row_id, amount_cents, owner_user_id, note)
             values ('UNREFERENCED_ADJUSTMENT',$1,$2,$3,$4,$5,$6,$7,$8) returning id`,
            [n.processor, n.mid, n.month, acc.id, importRowId, n.netCents, user.id,
              `Negative line ${n.lineId} (${n.netCents} cents) carries no reason and matches no existing line. `
              + `Columns in the file: ${parsed.header.join(', ')}`],
          );
          await tx.query(`insert into exception_events (exception_id, actor_email, kind, note) values ($1,$2,'created',$3)`,
            [ex.rows[0].id, user.email || null, 'unreferenced negative']);
          exceptionCount += 1;
          await tx.query(`update import_rows set status = 'held', message = $1 where id = $2`,
            [`unreferenced negative - queued as exception ${ex.rows[0].id}`, importRowId]);
          out.push({ row_no: rowNo, line_id: n.lineId, status: 'held', message: 'unreferenced negative', amount_cents: n.netCents });
          continue;
        }
        if (!held.rows[0]) {
          const ins = await tx.query(
            `insert into residual_lines (processing_account_id, processor, mid, month, source_line_id, net_cents, kind, reason, batch_id, created_by)
             values ($1,$2,$3,$4,$5,$6,'adjustment',$7,$8,$9) returning id`,
            [acc.id, n.processor, n.mid, n.month, n.lineId, n.netCents, reference, batchId, user.id],
          );
          await tx.query(`update import_rows set status = 'posted', residual_line_id = $1, message = $2 where id = $3`,
            [ins.rows[0].id, `reversal accepted: ${reference}`, importRowId]);
          posted += 1;
          out.push({ row_no: rowNo, line_id: n.lineId, status: 'posted', message: `reversal: ${reference}`, amount_cents: n.netCents });
          continue;
        }
        // A negative against a line we hold is a revision: it goes through the correction path below.
      }

      if (!acc.assignment_id && !acc.house_approved) {
        await upsertException(tx, {
          type: 'MISSING_ASSIGNMENT', processor: n.processor, mid: n.mid, month: n.month, accountId: acc.id,
          importRowId, amountCents: n.netCents, ownerUserId: user.id,
          note: 'No partner assignment in force for this month',
        });
        exceptionCount += 1;
        await tx.query(`update import_rows set status = 'held', message = $1 where id = $2`, ['missing assignment', importRowId]);
        out.push({ row_no: rowNo, line_id: n.lineId, status: 'held', message: 'missing assignment', amount_cents: n.netCents });
        continue;
      }

      if (acc.assignment_id && Number(acc.split_pct) <= 0) {
        await upsertException(tx, {
          type: 'ZERO_SPLIT', processor: n.processor, mid: n.mid, month: n.month, accountId: acc.id,
          partnerId: acc.partner_id, importRowId, amountCents: n.netCents, ownerUserId: user.id,
          note: `Split is ${acc.split_pct}%`,
        });
        exceptionCount += 1;
        await tx.query(`update import_rows set status = 'held', message = $1 where id = $2`, ['zero split', importRowId]);
        out.push({ row_no: rowNo, line_id: n.lineId, status: 'held', message: 'zero split', amount_cents: n.netCents });
        continue;
      }

      // House-approved accounts with no partner are allocated to the house, not queued.
      const existing = await tx.query(
        `select id, net_cents from residual_lines
          where processor = $1 and mid = $2 and month = $3 and source_line_id = $4 and kind = 'original'`,
        [n.processor, n.mid, n.month, n.lineId],
      );
      const orig = existing.rows[0];


      if (!orig) {
        const ins = await tx.query(
          `insert into residual_lines (processing_account_id, processor, mid, month, source_line_id, net_cents, kind, batch_id, created_by)
           values ($1,$2,$3,$4,$5,$6,'original',$7,$8) returning id`,
          [acc.id, n.processor, n.mid, n.month, n.lineId, n.netCents, batchId, user.id],
        );
        // House accounts are not "unresolved", but they are visible in the queue with the reason.
        if (acc.house_approved && !acc.assignment_id) {
          await upsertException(tx, {
            type: 'HOUSE_ACCOUNT', processor: n.processor, mid: n.mid, month: n.month, accountId: acc.id,
            importRowId, amountCents: n.netCents, ownerUserId: user.id,
            note: 'House-approved account: the share stays with Merchant Bloom, nothing is paid to a partner',
          });
        }
        await tx.query(`update import_rows set status = 'posted', residual_line_id = $1 where id = $2`, [ins.rows[0].id, importRowId]);
        posted += 1;
        out.push({ row_no: rowNo, line_id: n.lineId, status: 'posted', amount_cents: n.netCents });
        continue;
      }

      // Known line: compare with the effective amount (original + approved adjustments).
      const adj = await tx.query(
        `select coalesce(sum(net_cents),0)::bigint as delta from residual_lines where parent_line_id = $1 and kind = 'adjustment'`,
        [orig.id],
      );
      const effective = Number(orig.net_cents) + Number(adj.rows[0].delta);
      if (effective === n.netCents) {
        duplicates += 1;
        await tx.query(`update import_rows set status = 'duplicate', residual_line_id = $1, message = $2 where id = $3`,
          [orig.id, 'same line id and amount already posted', importRowId]);
        out.push({ row_no: rowNo, line_id: n.lineId, status: 'duplicate', amount_cents: n.netCents });
        continue;
      }

      const pending = await tx.query(
        `select id, new_cents from corrections where residual_line_id = $1 and status = 'pending'`, [orig.id],
      );
      if (pending.rows[0] && Number(pending.rows[0].new_cents) === n.netCents) {
        duplicates += 1;
        await tx.query(`update import_rows set status = 'duplicate', residual_line_id = $1, message = $2 where id = $3`,
          [orig.id, 'same correction already waiting for approval', importRowId]);
        out.push({ row_no: rowNo, line_id: n.lineId, status: 'duplicate', message: 'correction already pending', amount_cents: n.netCents });
        continue;
      }
      if (pending.rows[0]) {
        await tx.query(`update corrections set status = 'rejected', decided_at = now(), note = coalesce(note,'') || ' [superseded]' where id = $1`,
          [pending.rows[0].id]);
      }

      const corr = await tx.query(
        `insert into corrections (residual_line_id, old_cents, new_cents, requested_by, note)
         values ($1,$2,$3,$4,$5) returning id`,
        [orig.id, effective, n.netCents, user.id, `File ${filename} line ${n.lineId}`],
      );
      corrections += 1;
      await tx.query(`update import_rows set status = 'changed', residual_line_id = $1, message = $2 where id = $3`,
        [orig.id, `amount changed - correction ${corr.rows[0].id} waiting for owner approval`, importRowId]);
      out.push({ row_no: rowNo, line_id: n.lineId, status: 'changed', correction_id: corr.rows[0].id, amount_cents: n.netCents });
    }

    const postedBatch = await tx.query(
      `update import_batches set status = 'posted', posted_at = now() where id = $1 returning *`, [batchId],
    );
    return {
      batch: postedBatch.rows[0],
      rows: out,
      summary: { posted, duplicates, corrections, exceptions: exceptionCount, gross_cents: grossCents, layout },
    };
  });
}

export async function importFile(user, { kind, filename, csv }) {
  if (!filename) throw new HttpError(400, 'filename is required');
  if (!csv) throw new HttpError(400, 'csv content is required');
  if (kind === 'accounts') return importAccounts(user, { filename, csv });
  if (kind === 'residuals') return importResiduals(user, { filename, csv });
  throw new HttpError(400, 'kind must be accounts or residuals');
}
