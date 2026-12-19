import express from 'express';
import { many, one } from '../db.js';
import { HttpError, requireAuth, requireCapability, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { can } from '../rbac.js';
import {
  fetchOnly, getAdapter, lastRuns, listAdapters, loadConfigs, publicConfig, readCredential, runSync,
  saveCredential, testConnection,
} from '../domain/processors/sync.js';
import { missingFor } from '../domain/processors/feeds.js';
import { redact } from '../domain/processors/api-transport.js';

const router = express.Router();

const staff = (u) => u.role === 'OWNER' || u.role === 'EDITOR';

/** The adapter plus everything the screen needs: config, what is missing, last run, capability matrix. */
async function providerView(adapter, row, runs) {
  const firstFeed = Object.keys(adapter.api.feeds || {})[0] || 'residual';
  const missing = missingFor(adapter, row, firstFeed, readCredential(row));
  const last = runs.find((r) => r.transport === 'file');
  const lastApi = runs.find((r) => r.transport === 'api');
  return {
    key: adapter.key,
    label: adapter.label,
    proposal_note: adapter.proposalNote,
    capabilities: listAdapters().find((a) => a.key === adapter.key).capabilities,
    transports: {
      file: { available: adapter.file.dataTypes.length > 0, note: adapter.file.note, last_run: last || null },
      api: {
        available: adapter.api.verified,
        scaffolded: !adapter.api.verified,
        note: adapter.api.verified ? null : 'The transport is built; the provider values are not supplied yet.',
        last_run: lastApi || null,
        pending: adapter.api.pending,
      },
    },
    config: publicConfig(row),
    processor_name: row.processor_name || adapter.label,
    feeds: (listAdapters().find((a) => a.key === adapter.key) || {}).api?.feeds || [],
    environments: (listAdapters().find((a) => a.key === adapter.key) || {}).api?.environments || {},
    sftp: adapter.file.sftp || null,
    api_missing: missing,
    last_error: runs.find((r) => r.reject_reason)?.reject_reason || null,
    last_sync_at: runs[0]?.started_at || null,
    transport_in_use: last && (!lastApi || new Date(last.started_at) >= new Date(lastApi.started_at)) ? 'file' : (lastApi ? 'api' : 'file'),
    runs: runs.slice(0, 5),
  };
}

const DATA_TYPES = ['boarding', 'application_status', 'settled_volume', 'deposits', 'chargebacks', 'residual'];

router.get('/providers', requireAuth, requireCapability(staff, 'Processor sources are staff only'), wrap(async (_req, res) => {
  const rows = await loadConfigs();
  const providers = [];
  for (const row of rows) {
    const adapter = getAdapter(row.provider);
    if (!adapter) continue;
    providers.push(await providerView(adapter, row, await lastRuns(row.provider)));
  }
  res.json({ providers, adapters: listAdapters() });
}));

router.get('/providers/:key/runs', requireAuth, requireCapability(staff, 'Processor sources are staff only'), wrap(async (req, res) => {
  const adapter = getAdapter(req.params.key);
  if (!adapter) throw new HttpError(404, 'Unknown provider');
  res.json({ runs: await many('select * from sync_runs where provider = $1 order by started_at desc limit 50', [adapter.key]) });
}));

router.put('/providers/:key', requireAuth, requireCapability(can.managePartners, 'Only the owner can change a provider configuration'), wrap(async (req, res) => {
  const adapter = getAdapter(req.params.key);
  if (!adapter) throw new HttpError(404, 'Unknown provider');
  await loadConfigs();
  const before = await one('select * from provider_configs where provider = $1', [adapter.key]);
  const b = req.body || {};
  const schemes = ['unverified', 'header', 'bearer', 'query', 'basic'];
  if (b.auth_scheme && !schemes.includes(b.auth_scheme)) throw new HttpError(400, `auth_scheme must be one of ${schemes.join(', ')}`);
  const row = await one(
    `update provider_configs set
       processor_name = coalesce($2, processor_name),
       environment = coalesce($3, environment),
       base_url = coalesce($4, base_url),
       auth_scheme = coalesce($5, auth_scheme),
       auth_field = coalesce($6, auth_field),
       pagination = coalesce($7::jsonb, pagination),
       rate_limit = coalesce($8::jsonb, rate_limit),
       endpoints = coalesce($9::jsonb, endpoints),
       field_map = coalesce($10::jsonb, field_map),
       sftp = coalesce($12::jsonb, sftp),
       amount_units = coalesce($13::jsonb, amount_units),
       updated_by = $11, updated_at = now()
     where provider = $1 returning *`,
    [adapter.key, b.processor_name ?? null, b.environment ?? null, b.base_url ?? null, b.auth_scheme ?? null, b.auth_field ?? null,
      b.pagination === undefined ? null : JSON.stringify(b.pagination),
      b.rate_limit === undefined ? null : JSON.stringify(b.rate_limit),
      b.endpoints === undefined ? null : JSON.stringify(b.endpoints),
      b.field_map === undefined ? null : JSON.stringify(b.field_map),
      req.user.id,
      b.sftp === undefined ? null : JSON.stringify(b.sftp),
      b.amount_units === undefined ? null : JSON.stringify(b.amount_units)],
  );
  // The audit record holds the shape of the change, never a credential: there is none in this route.
  await logAudit(req, 'provider.config', 'provider_config', row.id, {
    before: publicConfig(before), after: publicConfig(row), note: `${adapter.label} configuration updated`,
  });
  res.json({ provider: await providerView(adapter, row, await lastRuns(adapter.key)) });
}));

router.put('/providers/:key/credential', requireAuth, requireCapability(can.managePartners, 'Only the owner can set a provider credential'), wrap(async (req, res) => {
  const adapter = getAdapter(req.params.key);
  if (!adapter) throw new HttpError(404, 'Unknown provider');
  await loadConfigs();
  const b = req.body || {};
  const fields = b.fields && typeof b.fields === 'object' ? b.fields : (b.credential ? { credential: b.credential } : null);
  if (!fields) throw new HttpError(400, 'Send fields: { name: value } with the credential');
  const row = await saveCredential(adapter.key, fields, req.user.id);
  // Note only the field names: the values are encrypted and never audited, logged or returned.
  await logAudit(req, 'provider.credential', 'provider_config', row.id, {
    note: `${adapter.label} credential stored (fields: ${Object.keys(fields).join(', ') || 'none'})`,
  });
  res.json({ provider: await providerView(adapter, row, await lastRuns(adapter.key)) });
}));

router.post('/providers/:key/test', requireAuth, requireCapability(can.managePartners, 'Only the owner can test a provider connection'), wrap(async (req, res) => {
  const adapter = getAdapter(req.params.key);
  if (!adapter) throw new HttpError(404, 'Unknown provider');
  await loadConfigs();
  const row = await one('select * from provider_configs where provider = $1', [adapter.key]);
  const result = await testConnection({ adapter, row, httpClient: req.app.locals.httpClient, dataType: req.body?.data_type });
  await one(
    `update provider_configs set last_test_at = now(), last_test_status = $2, last_test_detail = $3 where provider = $1`,
    [adapter.key, result.status, redact(result.detail, [])],
  );
  await logAudit(req, 'provider.test', 'provider_config', row.id, { note: `${adapter.label} connection test: ${result.status}` });
  res.json({ result });
}));

router.put('/providers/:key/sftp', requireAuth, requireCapability(can.managePartners, 'Only the owner can change the SFTP settings'), wrap(async (req, res) => {
  const adapter = getAdapter(req.params.key);
  if (!adapter) throw new HttpError(404, 'Unknown provider');
  if (!adapter.file.sftp) throw new HttpError(400, `${adapter.label} does not deliver files over SFTP`);
  await loadConfigs();
  const b = req.body || {};
  const before = await one('select * from provider_configs where provider = $1', [adapter.key]);
  const row = await one(
    `update provider_configs set sftp = coalesce($2::jsonb, sftp), updated_by = $3, updated_at = now()
      where provider = $1 returning *`,
    [adapter.key, b.sftp === undefined ? null : JSON.stringify(b.sftp), req.user.id],
  );
  await logAudit(req, 'provider.sftp', 'provider_config', row.id, {
    before: { sftp: before.sftp }, after: { sftp: row.sftp }, note: `${adapter.label} SFTP settings updated (no secret recorded)`,
  });
  res.json({ provider: await providerView(adapter, row, await lastRuns(adapter.key)) });
}));

router.post('/providers/:key/sftp/fetch', requireAuth, requireCapability(can.importFiles, 'Only the owner or an editor can fetch processor files'), wrap(async (req, res) => {
  const adapter = getAdapter(req.params.key);
  if (!adapter) throw new HttpError(404, 'Unknown provider');
  if (!adapter.file.sftp) throw new HttpError(400, `${adapter.label} does not deliver files over SFTP`);
  await loadConfigs();
  const row = await one('select * from provider_configs where provider = $1', [adapter.key]);
  const b = req.body || {};
  const run = await runSync({
    adapter, row, transport: 'sftp', userId: req.user.id,
    params: { date: b.date, Client: req.app.locals.sftpClient },
  });
  await logAudit(req, 'provider.sftp_sync', 'sync_run', run.id, {
    note: `${adapter.label} SFTP fetch for ${b.date || 'today'}: ${run.status}, ${run.rows_accepted} posted, ${run.rows_rejected} rejected`,
  });
  res.status(run.status === 'failed' ? 502 : 201).json({ run });
}));

router.post('/providers/:key/fetch', requireAuth, requireCapability(staff, 'Processor sources are staff only'), wrap(async (req, res) => {
  const adapter = getAdapter(req.params.key);
  if (!adapter) throw new HttpError(404, 'Unknown provider');
  await loadConfigs();
  const row = await one('select * from provider_configs where provider = $1', [adapter.key]);
  const b = req.body || {};
  const dataType = b.data_type || 'residual';
  if (!adapter.capabilities[dataType] || adapter.capabilities[dataType].api !== 'yes') {
    throw new HttpError(400, `${dataType} is not a documented API feed for ${adapter.label}`);
  }
  const result = await fetchOnly({
    adapter, row, dataType, httpClient: req.app.locals.httpClient,
    params: { from_date: b.from_date, to_date: b.to_date, id: b.id, MerchantCode: b.merchant_code, limit: b.limit },
  });
  res.status(result.status === 'failed' ? 502 : 200).json({ result });
}));

router.post('/providers/:key/sync', requireAuth, requireCapability(can.importFiles, 'Only the owner or an editor can run a sync'), wrap(async (req, res) => {
  const adapter = getAdapter(req.params.key);
  if (!adapter) throw new HttpError(404, 'Unknown provider');
  await loadConfigs();
  const row = await one('select * from provider_configs where provider = $1', [adapter.key]);
  const b = req.body || {};
  const transport = b.transport === 'api' ? 'api' : 'file';
  const run = await runSync({
    adapter, row, transport, csv: b.csv, filename: b.filename, dataType: b.data_type || 'residual',
    userId: req.user.id, httpClient: req.app.locals.httpClient,
  });
  await logAudit(req, 'provider.sync', 'sync_run', run.id, {
    note: `${adapter.label} ${transport} sync: ${run.status}, ${run.rows_accepted} accepted, ${run.rows_rejected} rejected`,
  });
  res.status(run.status === 'failed' ? 502 : 201).json({ run });
}));

router.get('/', requireAuth, requireCapability((u) => u.role === 'OWNER' || u.role === 'EDITOR', 'Processor sources are staff only'), wrap(async (_req, res) => {
  const sources = await many(
    `select s.*, u.email as verified_by_email from processor_sources s left join users u on u.id = s.verified_by
      order by s.processor`,
  );
  const caps = await many('select * from processor_capabilities');
  res.json({
    sources: sources.map((s) => ({ ...s, capabilities: caps.filter((c) => c.source_id === s.id) })),
    data_types: DATA_TYPES,
  });
}));

router.post('/', requireAuth, requireCapability(can.managePartners, 'Only the owner can add a processor source'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.processor) throw new HttpError(400, 'processor is required');
  const row = await one(
    `insert into processor_sources (processor, program, access_method, entitlement_status, credentials_needed, latency_note, history_note, cost_note, notes)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
    [b.processor, b.program || null, b.access_method || 'unknown', b.entitlement_status || 'unconfirmed',
      b.credentials_needed || null, b.latency_note || null, b.history_note || null, b.cost_note || null, b.notes || null],
  );
  await logAudit(req, 'processor.created', 'processor_source', row.id, { after: row });
  res.status(201).json({ source: row });
}));

router.patch('/:id', requireAuth, requireCapability(can.managePartners, 'Only the owner can change a processor source'), wrap(async (req, res) => {
  const before = await one('select * from processor_sources where id = $1', [req.params.id]);
  if (!before) throw new HttpError(404, 'Processor source not found');
  const allowed = ['program', 'access_method', 'entitlement_status', 'credentials_needed', 'latency_note', 'history_note', 'cost_note', 'notes'];
  const sets = []; const params = [];
  for (const k of allowed) {
    if (k in (req.body || {})) { params.push(req.body[k]); sets.push(`${k} = $${params.length}`); }
  }
  if (!sets.length) throw new HttpError(400, 'Nothing to update');
  if (req.body.entitlement_status === 'confirmed') {
    params.push(req.user.id);
    sets.push(`verified_at = now()`, `verified_by = $${params.length}`);
  }
  params.push(req.params.id);
  const row = await one(`update processor_sources set ${sets.join(', ')} where id = $${params.length} returning *`, params);
  await logAudit(req, 'processor.updated', 'processor_source', row.id, { before, after: row });
  res.json({ source: row });
}));

router.put('/:id/capabilities', requireAuth, requireCapability(can.managePartners, 'Only the owner can record processor capabilities'), wrap(async (req, res) => {
  const source = await one('select * from processor_sources where id = $1', [req.params.id]);
  if (!source) throw new HttpError(404, 'Processor source not found');
  const caps = Array.isArray(req.body?.capabilities) ? req.body.capabilities : [];
  for (const c of caps) {
    if (!DATA_TYPES.includes(c.data_type)) throw new HttpError(400, `data_type must be one of ${DATA_TYPES.join(', ')}`);
    await one(
      `insert into processor_capabilities (source_id, data_type, available, method, latency_note, notes)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (source_id, data_type) do update
         set available = excluded.available, method = excluded.method,
             latency_note = excluded.latency_note, notes = excluded.notes`,
      [source.id, c.data_type, c.available || 'unknown', c.method || null, c.latency_note || null, c.notes || null],
    );
  }
  await logAudit(req, 'processor.capabilities', 'processor_source', source.id, { note: `${caps.length} capabilities recorded` });
  res.json({ ok: true, capabilities: await many('select * from processor_capabilities where source_id = $1 order by data_type', [source.id]) });
}));

export default router;
