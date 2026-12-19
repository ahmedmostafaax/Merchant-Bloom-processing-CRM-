// Column mapping: a provider's file becomes ours through a saved, versioned mapping instead of a
// hard-coded header list. Detection preselects a known header; the saved mapping is what an import
// actually used, and the import keeps that version so an old file can be read back the same way.

import { one, many } from '../db.js';
import { HttpError } from '../http.js';
import { parseCsv } from '../lib/csv.js';

export const KINDS = ['residuals', 'deposits', 'chargebacks', 'settled_volume'];

/**
 * The fields each kind of file has to fill. `aliases` is what detection looks for, lower-cased and with
 * separators removed; `required` is what an import cannot run without.
 */
export const FIELD_SPECS = {
  residuals: [
    { key: 'line_id', label: 'Line id', required: true, aliases: ['lineid', 'line', 'reference', 'transactionid', 'txnid', 'id', 'txnref', 'txnreference', 'lineref'] },
    { key: 'mid', label: 'MID', required: true, aliases: ['mid', 'merchantid', 'merchantnumber', 'account', 'accountnumber', 'merchantaccountnumber', 'merchantaccount', 'merchant', 'merchantno'] },
    { key: 'month', label: 'Month (YYYY-MM)', required: true, aliases: ['month', 'period', 'statementmonth', 'residualmonth', 'yearmonth', 'stmtmonth', 'statementperiod'] },
    { key: 'net', label: 'Net amount', required: true, aliases: ['net', 'netusd', 'netcents', 'netamount', 'amount', 'residual', 'commission', 'netpay'] },
    { key: 'gross', label: 'Gross amount', required: false, aliases: ['gross', 'grossusd', 'grossamount', 'volume', 'salesamount', 'grossvol', 'grossvolume'] },
    { key: 'reason', label: 'Reason / kind', required: false, aliases: ['reason', 'kind', 'type', 'code', 'description', 'memo', 'adjustmentreason', 'note'] },
    { key: 'transaction_date', label: 'Transaction date', required: false, aliases: ['transactiondate', 'date', 'txndate', 'settlementdate'] },
    { key: 'processor', label: 'Processor (if the file mixes them)', required: false, aliases: ['processor', 'provider', 'network'] },
  ],
  deposits: [
    { key: 'reference', label: 'Deposit reference', required: true, aliases: ['reference', 'referencenumber', 'batchnumber', 'batchreference', 'depositid', 'trace'] },
    { key: 'amount', label: 'Amount', required: true, aliases: ['amount', 'amountusd', 'depositamount', 'net', 'netamount', 'releaseamount'] },
    { key: 'month', label: 'Month (YYYY-MM)', required: false, aliases: ['month', 'period', 'processingdate', 'effectivedate'] },
    { key: 'processor', label: 'Processor', required: false, aliases: ['processor', 'provider', 'network'] },
  ],
  chargebacks: [
    { key: 'case_number', label: 'Case number', required: true, aliases: ['casenumber', 'case', 'caseno', 'disputenumber', 'id'] },
    { key: 'amount', label: 'Amount', required: true, aliases: ['amount', 'caseamount', 'amountusd', 'disputeamount'] },
    { key: 'reason_code', label: 'Reason code', required: false, aliases: ['reasoncode', 'reason', 'reasondesc', 'codedescription'] },
    { key: 'received_at', label: 'Received date', required: false, aliases: ['receivedat', 'reportdate', 'transactiondate', 'date', 'receiveddate'] },
    { key: 'mid', label: 'MID', required: false, aliases: ['mid', 'merchantaccountnumber', 'merchantid', 'account'] },
  ],
  settled_volume: [
    { key: 'mid', label: 'MID', required: true, aliases: ['mid', 'merchantaccountnumber', 'merchantid', 'account'] },
    { key: 'batch_reference', label: 'Batch reference', required: true, aliases: ['batchreference', 'batchnumber', 'batchrefnum', 'batchid', 'reference'] },
    { key: 'settlement_date', label: 'Settlement date', required: false, aliases: ['settlementdate', 'batchdate', 'date', 'depositdate'] },
    { key: 'gross', label: 'Gross amount', required: false, aliases: ['gross', 'adtotalsale', 'salesamount', 'totalsale'] },
    { key: 'refunds', label: 'Refund amount', required: false, aliases: ['refunds', 'adtotalrefunds', 'refundamount', 'totalrefunds'] },
    { key: 'net', label: 'Net amount', required: true, aliases: ['net', 'adnetamt', 'netamount', 'netdepositamount', 'totalnetamt'] },
    { key: 'count', label: 'Transaction count', required: false, aliases: ['count', 'transactions', 'transactioncount', 'transactionscount'] },
  ],
};

const norm = (header) => String(header || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Preselect a mapping from the headers. Unknown headers are listed, never silently dropped. */
export function detectMapping(headers, kind) {
  const spec = FIELD_SPECS[kind];
  if (!spec) throw new HttpError(400, `kind must be one of ${KINDS.join(', ')}`);
  const mapping = {};
  const used = new Set();
  for (const field of spec) {
    const hit = headers.find((h) => !used.has(h) && field.aliases.includes(norm(h)));
    if (hit) { mapping[field.key] = hit; used.add(hit); }
    else mapping[field.key] = null;
  }
  return {
    kind,
    mapping,
    headers,
    unmapped_headers: headers.filter((h) => !used.has(h)),
    missing_required: spec.filter((f) => f.required && !mapping[f.key]).map((f) => f.key),
  };
}

export function validateMapping(kind, mapping) {
  const spec = FIELD_SPECS[kind];
  if (!spec) throw new HttpError(400, `kind must be one of ${KINDS.join(', ')}`);
  const clean = {};
  for (const field of spec) {
    const value = mapping?.[field.key];
    if (value === undefined || value === null || value === '') { clean[field.key] = null; continue; }
    clean[field.key] = String(value);
  }
  const missing = spec.filter((f) => f.required && !clean[f.key]).map((f) => f.label);
  if (missing.length) throw new HttpError(400, `The mapping is missing: ${missing.join(', ')}`);
  return clean;
}

/** Save a new version for a provider and kind. Versions only ever go up. */
export async function saveMapping({ provider, kind, mapping, headers, userId }) {
  const clean = validateMapping(kind, mapping);
  const next = await one(
    'select coalesce(max(version),0) + 1 as version from column_mappings where provider = $1 and kind = $2',
    [provider, kind],
  );
  return one(
    `insert into column_mappings (provider, kind, version, mapping, headers, created_by)
     values ($1,$2,$3,$4::jsonb,$5,$6) returning *`,
    [provider, kind, next.version, JSON.stringify(clean), headers || [], userId || null],
  );
}

export async function latestMapping(provider, kind) {
  return one(
    'select * from column_mappings where provider = $1 and kind = $2 order by version desc limit 1',
    [provider, kind],
  );
}

export async function getMapping(id) {
  return one('select * from column_mappings where id = $1', [id]);
}

export async function listMappings(provider, kind) {
  return many(
    'select * from column_mappings where ($1::text is null or provider = $1) and ($2::text is null or kind = $2) order by provider, kind, version desc',
    [provider || null, kind || null],
  );
}

/** One row of the source file, expressed in our field names. */
export function applyMappingRow(row, mapping) {
  const out = {};
  for (const [field, header] of Object.entries(mapping || {})) {
    if (!header) continue;
    out[field] = row[header] === undefined ? null : String(row[header]).trim();
  }
  return out;
}

function monthFrom(value) {
  const text = String(value || '').trim();
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(text)) return text;
  if (/^\d{6}$/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}`;
  if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(text)) {
    const [m, d, y] = text.split('/');
    return `${y}-${String(m).padStart(2, '0')}`;
  }
  const parsed = new Date(text);
  if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 7);
  return text;
}

const csvCell = (value) => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/**
 * Rewrite a file into the canonical CSV the existing importer already understands. Nothing is invented:
 * a row the mapping cannot fill keeps an empty cell, and the importer reports it as invalid with a reason.
 */
export function toCanonicalCsv({ csv, kind, mapping, defaultProcessor }) {
  const parsed = parseCsv(csv);
  const rows = parsed.rows.map((row) => applyMappingRow(row, mapping));
  if (kind === 'residuals') {
    const header = 'processor,mid,month,line_id,net_usd,reason';
    const lines = rows.map((r) => [
      r.processor || defaultProcessor || '',
      r.mid || '',
      monthFrom(r.month),
      r.line_id || '',
      r.net === null || r.net === undefined ? '' : String(r.net),
      r.reason || '',
    ].map(csvCell).join(','));
    return { csv: [header, ...lines].join('\n'), rowNumbers: parsed.rowNumbers };
  }
  if (kind === 'deposits') {
    const header = 'processor,month,reference,amount_usd';
    const lines = rows.map((r) => [
      r.processor || defaultProcessor || '',
      monthFrom(r.month),
      r.reference || '',
      r.amount === null || r.amount === undefined ? '' : String(r.amount),
    ].map(csvCell).join(','));
    return { csv: [header, ...lines].join('\n'), rowNumbers: parsed.rowNumbers };
  }
  return { rows, rowNumbers: parsed.rowNumbers };
}
