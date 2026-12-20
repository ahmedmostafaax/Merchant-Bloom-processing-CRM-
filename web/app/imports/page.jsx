'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { api, stamp, usd } from '../../lib/api';
import { Page, Err, Empty, Badge, TableSkeleton, useIncremental, ShowMore } from '../ui';

export default function ImportsPage() {
  const [batches, setBatches] = useState(null);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const [detail, setDetail] = useState(null);
  const [kind, setKind] = useState('residuals');
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);
  // Column mapping: a file with unknown headers is mapped once, saved per provider, reused after that.
  const [provider, setProvider] = useState('payarc');
  const [preview, setPreview] = useState(null);
  const [mapping, setMapping] = useState({});
  const [mappingSaved, setMappingSaved] = useState(null);
  const history = useIncremental(batches, 20);

  async function load() {
    try { setBatches((await api('/api/imports')).batches); } catch (err) { setError(err.message); }
  }
  useEffect(() => { load(); }, []);

  const mappingKind = kind === 'bank' ? 'deposits' : 'residuals';

  async function inspect() {
    const file = fileRef.current?.files?.[0];
    if (!file) { setError('Choose a file first.'); return; }
    setBusy(true); setError(null);
    try {
      const csv = await file.text();
      const p = await api('/api/imports/preview', { body: { filename: file.name, csv, kind: mappingKind, provider } });
      setPreview(p);
      setMapping(p.saved_mapping ? { ...p.saved_mapping.mapping } : { ...p.detected.mapping });
      setMappingSaved(p.saved_mapping || null);
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  async function upload(e) {
    e.preventDefault();
    const file = fileRef.current?.files?.[0];
    if (!file) return;
    setBusy(true); setError(null); setResult(null);
    try {
      const csv = await file.text();
      const body = { kind: kind === 'bank' ? 'deposits' : kind, filename: file.name, csv, provider };
      if (preview && Object.values(mapping).some(Boolean)) body.mapping = mapping;
      const r = await api('/api/imports', { body });
      setResult(r);
      if (fileRef.current) fileRef.current.value = '';
      setPreview(null);
      load();
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  async function saveMapping() {
    setError(null);
    try {
      const r = await api('/api/imports/mappings', { method: 'POST', body: { provider, kind: mappingKind, mapping, headers: preview?.headers || [] } });
      setMappingSaved(r.mapping);
    } catch (err) { setError(err.message); }
  }

  async function openBatch(id) {
    try { setDetail(await api(`/api/imports/${id}`)); } catch (err) { setError(err.message); }
  }

  return (
    <Page title="Imports" sub="Every file is kept as a version. A reordered copy of a file already imported adds nothing.">
      <div className="card">
        <h2>Upload a file</h2>
        <form className="row" onSubmit={upload}>
          <div style={{ flex: '0 0 190px' }}>
            <label>File type</label>
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="residuals">Residual file</option>
              <option value="accounts">Merchant / MID file</option>
              <option value="bank">Bank deposits</option>
            </select>
          </div>
          <div style={{ flex: '0 0 190px' }}>
            <label>Provider</label>
            <input value={provider} onChange={(e) => setProvider(e.target.value)} placeholder="payarc, wow_netevia, luqra" />
          </div>
          <div style={{ flex: '2 1 240px' }}>
            <label>CSV file</label>
            <input type="file" accept=".csv,text/csv" ref={fileRef} />
          </div>
          <div className="tight"><button type="button" onClick={inspect} disabled={busy}>Inspect columns</button></div>
          <div className="tight"><button className="primary" disabled={busy}>{busy ? 'Importing...' : 'Import'}</button></div>
        </form>
        <p className="small muted" style={{ marginTop: 8 }}>
          Residual layouts accepted: <span className="mono">processor,mid,month,line_id,net_usd</span> or{' '}
          <span className="mono">reference,period,net_cents,account,provider</span>. Bank files use{' '}
          <span className="mono">processor,month,reference,amount_usd</span>.
        </p>
      </div>

      <Err error={error} />

      {preview ? (
        <div className="card">
          <div className="spread">
            <h2 style={{ margin: 0 }}>Map the columns: {preview.filename}</h2>
            <span className="small muted">{preview.row_count} row(s)</span>
          </div>
          <p className="small muted">
            Known names are preselected. {preview.detected.missing_required.length
              ? `Still needed: ${preview.detected.missing_required.join(', ')}.`
              : 'Every required field is filled.'}
            {preview.detected.unmapped_headers.length ? ` Not used: ${preview.detected.unmapped_headers.join(', ')}.` : ''}
          </p>
          <div className="table-wrap"><table>
            <thead><tr><th>Our field</th><th>Column in this file</th></tr></thead>
            <tbody>
              {Object.keys(mapping).map((field) => (
                <tr key={field}>
                  <td>{field.replaceAll('_', ' ')}</td>
                  <td>
                    <select value={mapping[field] || ''} onChange={(e) => setMapping({ ...mapping, [field]: e.target.value || null })}>
                      <option value="">(not used)</option>
                      {preview.headers.map((h) => <option key={h} value={h}>{h}</option>)}
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
          <div className="row" style={{ marginTop: 10 }}>
            <div className="tight"><button type="button" onClick={saveMapping}>Save this mapping for {provider}</button></div>
            {mappingSaved ? <span className="small muted">Saved as version {mappingSaved.version}.</span> : null}
          </div>
          <details style={{ marginTop: 8 }}>
            <summary className="small">First rows as read</summary>
            <div className="table-wrap"><table>
              <thead><tr>{preview.headers.map((h) => <th key={h}>{h}</th>)}</tr></thead>
              <tbody>
                {preview.sample.map((row, i) => (
                  <tr key={i}>{preview.headers.map((h) => <td key={h} className="small">{row[h]}</td>)}</tr>
                ))}
              </tbody>
            </table></div>
          </details>
        </div>
      ) : null}

      {result ? (
        <div className="card">
          <h2>Result: {result.batch.filename}</h2>
          <p className="small">
            Status <Badge value={result.batch.status} /> · {result.rows.length} row(s) processed
          </p>
          {result.summary ? (
            <div className="row" style={{ gap: 8, marginTop: 4 }}>
              <span className={`badge ${result.summary.posted ? 'ok' : 'grey'}`}>{result.summary.posted || 0} posted</span>
              <span className={`badge ${result.summary.duplicates ? 'warn' : 'grey'}`}>{result.summary.duplicates || 0} duplicate</span>
              <span className={`badge ${result.summary.corrections ? 'info' : 'grey'}`}>{result.summary.corrections || 0} correction</span>
              <span className={`badge ${result.summary.exceptions ? 'bad' : 'grey'}`}>{result.summary.exceptions || 0} exception</span>
              {result.summary.gross_cents ? <span className="badge grey">{usd(result.summary.gross_cents)} gross</span> : null}
            </div>
          ) : null}
          {result.rows.length ? (
            <div className="table-wrap"><table>
              <thead><tr><th>Row</th><th>Line</th><th>Status</th><th>Message</th></tr></thead>
              <tbody>
                {result.rows.map((r) => (
                  <tr key={`${r.row_no}-${r.line_id}`}>
                    <td>{r.row_no}</td><td className="mono">{r.line_id || ''}</td>
                    <td><Badge value={r.status} /></td><td className="small">{r.message}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          ) : <Empty>Nothing was added by this file. Every row matched a line that is already posted, so the month is unchanged.</Empty>}
          {result.summary && result.summary.exceptions ? (
            <p className="small" style={{ marginTop: 8 }}>
              <Link href="/exceptions">{result.summary.exceptions} line(s) need a decision: open the exception queue →</Link>
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="card">
        <h2>Import history</h2>
        {!batches ? <TableSkeleton /> : batches.length === 0 ? <Empty>No files imported yet.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>When</th><th>Type</th><th>File</th><th className="num">Rows</th><th>Status</th><th>By</th><th></th></tr></thead>
            <tbody>
              {history.visible.map((b) => (
                <tr key={b.id}>
                  <td>{stamp(b.created_at)}</td>
                  <td>{b.kind}</td>
                  <td className="mono small">{b.filename}</td>
                  <td className="num">{b.row_count}</td>
                  <td><Badge value={b.status} /></td>
                  <td className="small">{b.uploaded_by || ''}</td>
                  <td><button className="small" onClick={() => openBatch(b.id)}>Rows</button></td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
        {batches && batches.length ? (
          <ShowMore remaining={history.remaining} shown={history.shown} total={history.total} onClick={history.showMore} />
        ) : null}
      </div>

      {detail ? (
        <div className="card">
          <div className="spread">
            <h2>Batch {detail.batch.filename}</h2>
            <button className="small" onClick={() => setDetail(null)}>Close</button>
          </div>
          <div className="table-wrap"><table>
            <thead><tr><th>Row</th><th>Line</th><th>Status</th><th>Message</th></tr></thead>
            <tbody>
              {detail.rows.map((r) => (
                <tr key={r.row_no}>
                  <td>{r.row_no}</td><td className="mono">{r.line_id || ''}</td>
                  <td><Badge value={r.status} /></td><td className="small">{r.message || ''}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </div>
      ) : null}
    </Page>
  );
}
