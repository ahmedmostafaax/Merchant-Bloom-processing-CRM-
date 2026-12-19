import { one, many } from '../../db.js';
import { importFile } from '../imports.js';
import { decryptBuffer, encryptBuffer } from '../securestore.js';
import { assertAdapter, capabilityMatrix, pendingFor, DATA_TYPE_KEYS } from './interface.js';
import { payarc } from './adapters/payarc.js';
import { wowNetevia } from './adapters/wow-netevia.js';
import { luqra } from './adapters/luqra.js';
import { effectiveConfig, feedCatalogue, fetchFeed, missingFor } from './feeds.js';
import { postChargebacks, postDeposits, postSettledVolume } from './post.js';
import { fetchDatedExports, missingSftpConfig } from './sftp.js';
import { AuthError, NotConfiguredError, ProviderError, redact, secretValues } from './api-transport.js';

const ADAPTERS = [payarc, wowNetevia, luqra].map(assertAdapter);

export function listAdapters() {
  return ADAPTERS.map((a) => ({
    key: a.key,
    label: a.label,
    proposalNote: a.proposalNote,
    capabilities: capabilityMatrix(a),
    file: a.file,
    api: {
      verified: a.api.verified,
      environments: a.api.environments || {},
      defaultEnvironment: a.api.defaultEnvironment || null,
      productionBaseUrlDocumented: a.api.productionBaseUrlDocumented !== false,
      authScheme: a.api.auth?.scheme || null,
      authNote: a.api.auth?.note || null,
      rateLimitNote: a.api.rateLimit?.note || null,
      pagination: a.api.pagination || null,
      feeds: feedCatalogue(a),
      applicationApi: a.api.applicationApi || null,
      pending: pendingFor(a),
    },
    transports: {
      file: { available: a.file.dataTypes.length > 0, note: a.file.note },
      sftp: a.file.sftp || null,
      api: { available: a.api.verified, documented: Boolean(a.api.feeds && Object.keys(a.api.feeds).length) },
    },
  }));
}

export function getAdapter(key) {
  return ADAPTERS.find((a) => a.key === key) || null;
}

/** Ensure the three config rows exist, then read them. */
export async function loadConfigs() {
  for (const adapter of ADAPTERS) {
    await one(
      `insert into provider_configs (provider, display_name) values ($1,$2) on conflict (provider) do nothing`,
      [adapter.key, adapter.label],
    );
  }
  return many('select * from provider_configs order by display_name');
}

/** The config as the API and the UI may see it: never the credential, only which fields are stored. */
export function publicConfig(row) {
  if (!row) return null;
  return {
    provider: row.provider,
    display_name: row.display_name,
    processor_name: row.processor_name,
    environment: row.environment,
    base_url: row.base_url,
    auth_scheme: row.auth_scheme,
    auth_field: row.auth_field,
    pagination: row.pagination,
    rate_limit: row.rate_limit,
    endpoints: row.endpoints,
    field_map: row.field_map,
    credential_fields: row.credential_fields,
    has_credential: Boolean(row.credential_ciphertext),
    updated_at: row.updated_at,
    last_test_at: row.last_test_at,
    last_test_status: row.last_test_status,
    last_test_detail: row.last_test_detail,
  };
}

/** Encrypt and store a credential. The plaintext never touches a column, a log line or an audit row. */
export async function saveCredential(provider, fields, userId) {
  const values = Object.entries(fields || {}).filter(([, v]) => String(v || '').trim() !== '');
  if (!values.length) throw new Error('At least one credential field is required');
  const plain = JSON.stringify(Object.fromEntries(values.map(([k, v]) => [k, String(v)])));
  const enc = encryptBuffer(Buffer.from(plain, 'utf8'));
  return one(
    `update provider_configs
        set credential_iv = $2, credential_tag = $3, credential_ciphertext = $4,
            credential_fields = $5, updated_by = $6, updated_at = now()
      where provider = $1 returning *`,
    [provider, enc.iv, enc.tag, enc.ciphertext, values.map(([k]) => k), userId],
  );
}

export function readCredential(row) {
  if (!row?.credential_ciphertext) return null;
  const plain = decryptBuffer({ iv: row.credential_iv, tag: row.credential_tag, ciphertext: row.credential_ciphertext });
  return JSON.parse(plain.toString('utf8'));
}

/**
 * Test one documented feed. Reports precisely what failed: not configured (with the missing list), an
 * auth refusal, a provider error, or ok. Nothing is retried into a loop and nothing is guessed.
 */
export async function testConnection({ adapter, row, httpClient, sleep, dataType }) {
  const chosen = dataType || Object.keys(adapter.api.feeds || {})[0] || 'residual';
  const credential = readCredential(row);
  const missing = missingFor(adapter, row, chosen, credential);
  if (missing.length) {
    return { ok: false, status: 'not_configured', missing, detail: `Not configured yet. Missing: ${missing.join(', ')}.`, data_type: chosen };
  }
  try {
    const result = await fetchFeed({ adapter, row, dataType: chosen, credential, params: { from_date: '2026-11-01', to_date: '2026-11-30' }, httpClient, sleep });
    return { ok: true, status: 'ok', missing: [], detail: `Reached the provider on ${effectiveConfig(adapter, row, chosen).base_url} and read ${result.items.length} row(s) from the ${chosen} feed.`, data_type: chosen };
  } catch (err) {
    const secrets = secretValues(credential);
    if (err instanceof AuthError) return { ok: false, status: 'auth_failed', missing: [], detail: redact(err.message, secrets), data_type: chosen };
    if (err instanceof ProviderError) return { ok: false, status: 'provider_error', missing: [], detail: redact(err.message, secrets), data_type: chosen };
    if (err instanceof NotConfiguredError) return { ok: false, status: 'not_configured', missing: err.missing, detail: redact(err.message, secrets), data_type: chosen };
    return { ok: false, status: 'failed', missing: [], detail: redact(err.message, secrets), data_type: chosen };
  }
}

function pick(item, fieldMap, field) {
  const name = fieldMap?.[field];
  if (!name) return undefined;
  if (name.startsWith('literal:')) return name.slice('literal:'.length);
  return item?.[name] ?? item?.raw?.[name];
}

export function mapFeedRow(item, fieldMap) {
  const lineId = pick(item, fieldMap, 'line_id');
  const mid = pick(item, fieldMap, 'mid');
  const month = pick(item, fieldMap, 'month');
  const amount = pick(item, fieldMap, 'amount');
  const reason = pick(item, fieldMap, 'reason');
  const problems = [];
  if (lineId === undefined || lineId === null || String(lineId).trim() === '') problems.push('line identifier is missing');
  if (mid === undefined || mid === null || String(mid).trim() === '') problems.push('mid is missing');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month || '').trim())) problems.push(`month "${month ?? ''}" is not YYYY-MM`);
  const rawAmount = amount === undefined || amount === null ? '' : String(amount).trim();
  const cleaned = rawAmount.replace(/[^0-9.-]/g, '');
  const cents = rawAmount === '' || cleaned === '' || !/[0-9]/.test(cleaned) ? null : Number(cleaned);
  if (cents === null || Number.isNaN(cents)) problems.push(`amount "${amount ?? ''}" is not a number`);
  return {
    row: {
      mid: mid === undefined || mid === null ? '' : String(mid).trim(),
      month: String(month || '').trim(),
      line_id: lineId === undefined || lineId === null ? '' : String(lineId).trim(),
      amount_cents: Number.isFinite(cents) ? Math.round(cents) : null,
      reason: reason === undefined || reason === null ? '' : String(reason).replace(/[\r\n,]+/g, ' '),
    },
    problems,
  };
}

function toCsv(rows, processorName) {
  const header = 'processor,mid,month,line_id,net_usd,reason';
  const lines = rows.map((r) => [processorName, r.mid, r.month, r.line_id, (r.amount_cents / 100).toFixed(2), r.reason].join(','));
  return [header, ...lines].join('\n');
}

async function startRun({ provider, transport, dataType, filename, userId }) {
  return one(
    `insert into sync_runs (provider, transport, data_type, status, filename, triggered_by)
     values ($1,$2,$3,'running',$4,$5) returning *`,
    [provider, transport, dataType, filename || null, userId || null],
  );
}

async function finishRun(id, patch) {
  const sets = [];
  const params = [];
  for (const [key, value] of Object.entries(patch)) {
    params.push(value);
    sets.push(`${key} = $${params.length}`);
  }
  params.push(id);
  return one(`update sync_runs set ${sets.join(', ')}, finished_at = now() where id = $${params.length} returning *`, params);
}

function countsFromSummary(summary, rows = []) {
  const invalid = rows.filter((r) => r.status === 'invalid').length;
  const held = rows.filter((r) => r.status === 'held').length;
  return {
    rows_accepted: Number(summary.posted || 0) + Number(summary.duplicates || 0),
    rows_rejected: invalid,
    held,
    corrections: Number(summary.corrections || 0),
  };
}

/** Post a CSV through the existing pipeline. Used by the file transport and by a posted API feed. */
async function postCsv({ adapter, row, csv, filename, userId }) {
  const result = await importFile({ id: userId }, { kind: 'residuals', filename, csv });
  const counts = countsFromSummary(result.summary, result.rows);
  return { result, counts };
}

/**
 * Run one sync.
 * - file: the provider's CSV through the existing pipeline.
 * - api: the documented feed, mapped with the configured field names, then the same pipeline, so
 *   provider plus line id stays the idempotency key and a replay adds nothing.
 * Posting is only built for residual lines today; other documented feeds are fetched and recorded
 * without touching the ledger.
 */
export async function runSync({ adapter, row, transport, csv, filename, dataType = 'residual', userId, httpClient, sleep, params = {} }) {
  if (!DATA_TYPE_KEYS.includes(dataType)) throw new Error(`Unknown data type ${dataType}`);
  const run = await startRun({ provider: adapter.key, transport, dataType, filename, userId });

  if (transport === 'file') {
    if (!csv) return finishRun(run.id, { status: 'failed', reject_reason: 'No file content was supplied' });
    const { result, counts } = await postCsv({ adapter, row, csv, filename: filename || `${adapter.key}.csv`, userId });
    return finishRun(run.id, {
      status: counts.rows_rejected > 0 ? 'partial' : 'ok',
      rows_fetched: Number(result.batch.row_count || result.rows.length),
      rows_accepted: counts.rows_accepted,
      rows_rejected: counts.rows_rejected,
      reject_reason: counts.rows_rejected > 0 ? result.rows.filter((r) => r.status === 'invalid').map((r) => r.message).join('; ') : null,
      import_batch_id: result.batch.id,
      detail: { duplicates: result.summary.duplicates || 0, held: counts.held, corrections: counts.corrections, layout: result.summary.layout || null },
    });
  }

  if (transport === 'sftp') {
    let result;
    try {
      result = await runSftpSync({ adapter, row, date: params.date || new Date().toISOString().slice(0, 10), userId, syncRunId: run.id, Client: params.Client });
    } catch (err) {
      return finishRun(run.id, { status: 'failed', reject_reason: redact(err.message, secretValues(readCredential(row))), detail: { error: err.name, status: err.status || null } });
    }
    if (result.status === 'not_configured') {
      return finishRun(run.id, { status: 'not_configured', reject_reason: `Not configured: missing ${result.missing.join(', ')}`, detail: { missing: result.missing } });
    }
    return finishRun(run.id, {
      status: result.status,
      rows_fetched: result.files.reduce((acc, f) => acc + (f.fetched || 0), 0),
      rows_accepted: result.posted,
      rows_rejected: result.rejected.length,
      reject_reason: result.rejected.length ? result.rejected.slice(0, 5).map((r) => r.reason).join(' | ') : null,
      detail: { files: result.files },
    });
  }

  const credential = readCredential(row);
  const missing = missingFor(adapter, row, dataType, credential);
  if (missing.length) {
    return finishRun(run.id, { status: 'not_configured', reject_reason: `Not configured: missing ${missing.join(', ')}`, detail: { missing } });
  }

  let fetched;
  try {
    fetched = await fetchFeed({ adapter, row, dataType, credential, params, httpClient, sleep });
  } catch (err) {
    return finishRun(run.id, {
      status: 'failed',
      reject_reason: redact(err.message, secretValues(credential)),
      detail: { error: err.name, status: err.status || null, missing: err.missing || undefined },
    });
  }

  if (!adapter.capabilities[dataType] || adapter.capabilities[dataType].api !== 'yes') {
    return finishRun(run.id, {
      status: 'failed',
      rows_fetched: fetched.items.length,
      reject_reason: `${dataType} is not a documented API feed for ${adapter.label}`,
    });
  }

  const fieldMap = { ...(adapter.api.feeds?.[dataType]?.field_map || {}), ...(row.field_map || {}) };
  // The residual mapping is only meaningful for residual lines; other feeds map to their own records.
  const mapped = dataType === 'residual' ? fetched.items.map((item) => mapFeedRow(item, fieldMap)) : [];
  const good = mapped.filter((m) => m.problems.length === 0).map((m) => m.row);
  const bad = mapped.filter((m) => m.problems.length > 0);

  if (dataType !== 'residual') {
    let posted;
    try {
      posted = await postFeed({ adapter, row, dataType, items: fetched.items, syncRunId: run.id, userId });
    } catch (err) {
      return finishRun(run.id, {
        status: 'failed',
        rows_fetched: fetched.items.length,
        reject_reason: redact(err.message, secretValues(credential)),
        detail: { error: err.name, status: err.status || null },
      });
    }
    const rejectedRows = [...posted.rejected, ...bad];
    return finishRun(run.id, {
      status: rejectedRows.length ? (posted.posted ? 'partial' : 'failed') : 'ok',
      rows_fetched: fetched.items.length,
      rows_accepted: posted.posted,
      rows_rejected: rejectedRows.length,
      reject_reason: rejectedRows.length ? rejectedRows.slice(0, 5).map((r) => r.reason).join(' | ') : null,
      detail: { pages: fetched.pages, duplicates: posted.duplicates, rejected_rows: rejectedRows.slice(0, 20).map((r) => r.row), target: posted.target },
    });
  }

  if (!good.length) {
    return finishRun(run.id, {
      status: bad.length ? 'failed' : 'ok',
      rows_fetched: fetched.items.length,
      rows_rejected: bad.length,
      reject_reason: bad.length ? bad.slice(0, 5).map((b) => b.problems.join('; ')).join(' | ') : null,
      detail: { pages: fetched.pages, rejected_rows: bad.slice(0, 20).map((b) => b.row) },
    });
  }

  const processorName = row.processor_name || adapter.label;
  const { result, counts } = await postCsv({ adapter, row, csv: toCsv(good, processorName), filename: filename || `${adapter.key}-api.csv`, userId });
  return finishRun(run.id, {
    status: counts.rows_rejected + bad.length > 0 ? 'partial' : 'ok',
    rows_fetched: fetched.items.length,
    rows_accepted: counts.rows_accepted,
    rows_rejected: counts.rows_rejected + bad.length,
    reject_reason: bad.length ? bad.slice(0, 5).map((b) => b.problems.join('; ')).join(' | ') : null,
    import_batch_id: result.batch.id,
    detail: { pages: fetched.pages, duplicates: result.summary.duplicates || 0, held: counts.held, corrections: counts.corrections, rejected_rows: bad.slice(0, 20).map((b) => b.row) },
  });
}

function pickMapped(item, fieldMap, field) {
  const name = fieldMap?.[field];
  if (!name) return undefined;
  return item?.[name] ?? item?.raw?.[name];
}

/** Map a fetched item into the record its target table expects, using documented field names. */
function mapForTarget(item, fieldMap) {
  const out = {};
  for (const field of Object.keys(fieldMap || {})) out[field] = pickMapped(item, fieldMap, field);
  return out;
}

/**
 * Post a non-residual feed into its proper record. Volume, deposits and chargebacks each have a table
 * and existing controls; nothing here writes a residual line or skips the month lock.
 */
async function postFeed({ adapter, row, dataType, items, syncRunId, userId }) {
  const feed = adapter.api.feeds?.[dataType] || {};
  const fieldMap = { ...(feed.field_map || {}), ...(row.field_map || {}) };
  const unit = (row.amount_units || {})[dataType] || feed.amount_unit || 'cents';
  const mapped = items.map((item) => ({ ...mapForTarget(item, fieldMap), unit }));
  const processorName = row.processor_name || adapter.label;
  if (dataType === 'settled_volume') {
    const result = await postSettledVolume({ processor: processorName, rows: mapped, source: 'api', syncRunId, userId });
    return { ...result, target: 'settled_volume' };
  }
  if (dataType === 'deposits') {
    const result = await postDeposits({ processor: processorName, rows: mapped, userId });
    return { ...result, target: 'deposits' };
  }
  if (dataType === 'chargebacks') {
    const result = await postChargebacks({ processor: processorName, rows: mapped, userId });
    return { ...result, target: 'disputes' };
  }
  return { posted: 0, duplicates: 0, rejected: mapped.map((r) => ({ row: r, reason: `${dataType} has no posting target` })), target: null };
}

/**
 * Fetch Netevia's dated files over SFTP and post each one. CSV goes through the saved column mapping;
 * an XML or JSON export is parsed with the documented field names.
 */
async function runSftpSync({ adapter, row, date, userId, syncRunId, Client }) {
  const credential = readCredential(row);
  const missing = missingSftpConfig(row, credential);
  if (missing.length) return { status: 'not_configured', missing, posted: 0, rejected: [], files: [] };

  const fetched = await fetchDatedExports({ row, credential, date, Client });
  const results = [];
  let posted = 0;
  const rejected = [];
  for (const file of fetched.files) {
    if (file.error) { results.push({ type: file.type, path: file.path, error: file.error }); continue; }
    const dataType = file.type === 'Transactions' ? 'settled_volume' : file.type === 'ACH' ? 'deposits' : file.type === 'Chargeback' ? 'chargebacks' : null;
    if (!dataType) { results.push({ type: file.type, path: file.path, skipped: 'no posting target for this export' }); continue; }
    const fieldMap = { ...(adapter.file.sftp.field_maps?.[dataType] || {}), ...(row.field_map || {}) };
    const unit = (row.amount_units || {})[dataType] || adapter.file.sftp.amount_units?.[dataType] || 'cents';
    const mapped = file.records.map((record) => {
      const out = { unit };
      for (const [field, source] of Object.entries(fieldMap)) out[field] = record[source] ?? record[`${source}_#text`];
      return out;
    });
    let result;
    const processorName = row.processor_name || adapter.label;
    if (dataType === 'settled_volume') result = await postSettledVolume({ processor: processorName, rows: mapped, source: 'file', syncRunId, userId });
    else if (dataType === 'deposits') result = await postDeposits({ processor: processorName, rows: mapped, userId });
    else result = await postChargebacks({ processor: processorName, rows: mapped, userId });
    posted += result.posted;
    rejected.push(...result.rejected);
    results.push({ type: file.type, path: file.path, format: file.format, fetched: file.records.length, posted: result.posted, duplicates: result.duplicates, rejected: result.rejected.length });
  }
  return { status: rejected.length ? 'partial' : 'ok', missing: [], posted, rejected, files: results };
}

/** Fetch one documented feed without touching the ledger. Returns the rows and how they were mapped. */
export async function fetchOnly({ adapter, row, dataType, httpClient, sleep, params = {} }) {
  const credential = readCredential(row);
  const missing = missingFor(adapter, row, dataType, credential);
  if (missing.length) return { status: 'not_configured', missing, items: [] };
  try {
    const fetched = await fetchFeed({ adapter, row, dataType, credential, params, httpClient, sleep });
    return { status: 'ok', missing: [], pages: fetched.pages, items: fetched.items.slice(0, 50), count: fetched.items.length };
  } catch (err) {
    return { status: 'failed', missing: err.missing || [], items: [], error: redact(err.message, secretValues(credential)), error_name: err.name };
  }
}

export async function lastRuns(provider, limit = 5) {
  return many('select * from sync_runs where provider = $1 order by started_at desc limit $2', [provider, limit]);
}
