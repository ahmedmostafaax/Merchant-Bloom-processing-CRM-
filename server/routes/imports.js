import express from 'express';
import { many, one } from '../db.js';
import { requireAuth, requireCapability, HttpError, wrap } from '../http.js';
import { logAudit } from '../audit.js';
import { can } from '../rbac.js';
import { importFile } from '../domain/imports.js';
import { detectMapping, getMapping, latestMapping, listMappings, saveMapping, toCanonicalCsv, KINDS } from '../domain/mapping.js';
import { importBankFile } from '../domain/deposits.js';

const router = express.Router();

router.get('/', requireAuth, requireCapability(can.importFiles, 'Only the owner or an editor can see the import history'), wrap(async (_req, res) => {
  const rows = await many(
    `select b.id, b.kind, b.processor, b.month, b.filename, b.row_count, b.status, b.created_at, b.posted_at, b.note,
            u.email as uploaded_by,
            (select count(*)::int from import_rows r where r.batch_id = b.id and r.status = 'posted') as posted_rows,
            (select count(*)::int from import_rows r where r.batch_id = b.id and r.status = 'duplicate') as duplicate_rows,
            (select count(*)::int from import_rows r where r.batch_id = b.id and r.status = 'changed') as changed_rows,
            (select count(*)::int from import_rows r where r.batch_id = b.id and r.status in ('held','invalid')) as held_rows
       from import_batches b left join users u on u.id = b.uploaded_by
      order by b.created_at desc limit 100`,
  );
  res.json({ batches: rows });
}));

// ---------------------------------------------------------------- column mapping

router.post('/preview', requireAuth, requireCapability(can.importFiles, 'Only the owner or an editor can inspect a file'), wrap(async (req, res) => {
  const { filename, csv, kind = 'residuals', provider } = req.body || {};
  if (!filename || !csv) throw new HttpError(400, 'filename and csv are required');
  if (!KINDS.includes(kind)) throw new HttpError(400, `kind must be one of ${KINDS.join(', ')}`);
  const { parseCsv } = await import('../lib/csv.js');
  const parsed = parseCsv(csv);
  const detected = detectMapping(parsed.header, kind);
  const saved = provider ? await latestMapping(provider, kind) : null;
  res.json({
    filename,
    kind,
    headers: parsed.header,
    sample: parsed.rows.slice(0, 5),
    row_count: parsed.rows.length,
    detected,
    saved_mapping: saved,
  });
}));

router.get('/mappings', requireAuth, requireCapability(can.importFiles, 'Only the owner or an editor can see mappings'), wrap(async (req, res) => {
  res.json({ mappings: await listMappings(req.query.provider || null, req.query.kind || null) });
}));

router.post('/mappings', requireAuth, requireCapability(can.importFiles, 'Only the owner or an editor can save a mapping'), wrap(async (req, res) => {
  const b = req.body || {};
  if (!b.provider) throw new HttpError(400, 'provider is required');
  if (!KINDS.includes(b.kind)) throw new HttpError(400, `kind must be one of ${KINDS.join(', ')}`);
  const row = await saveMapping({ provider: b.provider, kind: b.kind, mapping: b.mapping, headers: b.headers, userId: req.user.id });
  await logAudit(req, 'import.mapping', 'column_mapping', row.id, { note: `${b.provider} ${b.kind} mapping v${row.version}` });
  res.status(201).json({ mapping: row });
}));

router.get('/:id', requireAuth, requireCapability(can.importFiles, 'Only the owner or an editor can see the import history'), wrap(async (req, res) => {
  const batch = await one('select * from import_batches where id = $1', [req.params.id]);
  if (!batch) throw new HttpError(404, 'Import not found');
  const rows = await many(
    `select row_no, line_id, status, message, raw from import_rows where batch_id = $1 order by row_no`, [req.params.id],
  );
  res.json({ batch, rows });
}));

router.post('/', requireAuth, requireCapability(can.importFiles, 'Only the owner or an editor can import files'), wrap(async (req, res) => {
  const { kind, filename, csv, mapping_id: mappingId, mapping: inlineMapping, provider } = req.body || {};
  let effectiveCsv = csv;
  let usedMapping = null;

  if (mappingId || inlineMapping) {
    const mappingRow = mappingId
      ? await getMapping(mappingId)
      : await saveMapping({ provider: provider || 'manual', kind: kind === 'deposits' ? 'deposits' : 'residuals', mapping: inlineMapping, headers: [], userId: req.user.id });
    if (!mappingRow) throw new HttpError(404, 'Mapping not found');
    usedMapping = mappingRow;
    if (mappingRow.kind === 'deposits') {
      const { csv: canonical } = toCanonicalCsv({ csv, kind: 'deposits', mapping: mappingRow.mapping, defaultProcessor: provider });
      const result = await importBankFile(req.user, { filename, csv: canonical });
      await logAudit(req, 'deposits.imported', 'deposit', null, { note: `${filename} via mapping v${mappingRow.version}: ${result.rows.length} rows` });
      res.status(201).json(result);
      return;
    }
    if (mappingRow.kind !== 'residuals') throw new HttpError(400, `A ${mappingRow.kind} mapping is not imported through the residual pipeline`);
    effectiveCsv = toCanonicalCsv({ csv, kind: 'residuals', mapping: mappingRow.mapping, defaultProcessor: provider }).csv;
  }

  const result = await importFile(req.user, { kind, filename, csv: effectiveCsv });
  if (usedMapping) {
    await one('update import_batches set mapping_id = $1 where id = $2', [usedMapping.id, result.batch.id]);
    result.batch.mapping_id = usedMapping.id;
    result.mapping = { id: usedMapping.id, version: usedMapping.version, provider: usedMapping.provider, kind: usedMapping.kind };
  }
  await logAudit(req, 'import.posted', 'import_batch', result.batch.id, {
    after: result.batch, note: `${result.batch.kind} ${result.batch.filename}: ${JSON.stringify(result.summary)}`,
  });
  res.status(201).json(result);
}));

export default router;
