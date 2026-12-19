'use client';

import { useEffect, useRef, useState } from 'react';
import { api, usd, stamp } from '../../lib/api';
import { Page, Err, Empty, Badge, TableSkeleton } from '../ui';

export default function MigrationsPage() {
  const [runs, setRuns] = useState(null);
  const [detail, setDetail] = useState(null);
  const [me, setMe] = useState(null);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState('');
  const [processor, setProcessor] = useState('PayArc');
  const [close, setClose] = useState({ month: '2026-11', source_total_usd: '' });
  const fileRef = useRef(null);

  async function load() {
    try { setRuns((await api('/api/migrations')).runs); setError(null); } catch (err) { setError(err.message); }
  }
  useEffect(() => { api('/api/auth/me').then((d) => setMe(d.user)).catch(() => {}); load(); }, []);

  const isOwner = me?.role === 'OWNER';

  async function stage(e) {
    e.preventDefault();
    const file = fileRef.current?.files?.[0];
    if (!file) return;
    setError(null); setMsg('');
    try {
      const csv = await file.text();
      const r = await api('/api/migrations', { body: { processor, filename: file.name, csv } });
      setMsg(`Staged ${r.totals.rows} rows: ${r.totals.new} new, ${r.totals.matched} already in the book, ${r.totals.unmatched} unmatched.`);
      if (fileRef.current) fileRef.current.value = '';
      load();
    } catch (err) { setError(err.message); }
  }

  async function open(id) {
    setError(null);
    try { setDetail(await api(`/api/migrations/${id}`)); } catch (err) { setError(err.message); }
  }

  async function act(id, action, body = {}) {
    setError(null); setMsg('');
    try {
      const r = await api(`/api/migrations/${id}/${action}`, { body });
      setMsg(action === 'validate' ? 'Validated.'
        : action === 'shadow-close' ? `Shadow close recorded: delta ${usd(r.shadow_close.delta_cents)} (${r.closes} of 2).`
          : action === 'commit' ? `${r.created} accounts created from this run.`
            : `${r.removed} accounts removed.`);
      load(); open(id);
    } catch (err) { setError(err.message); }
  }

  return (
    <Page title="Processor mapping & migration" sub="Each processor is its own source with its own access record. A tracker copy is staged, validated, shadow-closed twice, then committed - and can be rolled back.">
      <Err error={error} />
      {msg ? <div className="notice ok">{msg}</div> : null}

      <div className="card">
        <h2>Stage a tracker copy</h2>
        <form className="row" onSubmit={stage}>
          <div style={{ flex: '0 0 180px' }}>
            <label>Processor</label>
            <select value={processor} onChange={(e) => setProcessor(e.target.value)}>
              <option>PayArc</option><option>WOW/Netevia</option><option>Luqra</option>
            </select>
          </div>
          <div><label>Tracker CSV</label><input type="file" accept=".csv,text/csv" ref={fileRef} /></div>
          <div className="tight"><button className="primary">Stage</button></div>
        </form>
        <p className="small muted" style={{ marginTop: 8 }}>
          Columns: business, legal_owner, contact_name, contact_email, location, processor, mid, partner, split_pct, status, opened_on.
          MIDs are text, so leading zeros survive.
        </p>
      </div>

      <div className="card">
        <h2>Runs</h2>
        {!runs ? <TableSkeleton /> : runs.length === 0 ? <Empty>No tracker copy staged yet.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>When</th><th>Processor</th><th>File</th><th>Status</th><th className="num">Rows</th><th className="num">Closes</th><th></th></tr></thead>
            <tbody>
              {runs.map((r) => (
                <tr key={r.id}>
                  <td className="small">{stamp(r.created_at)}</td>
                  <td>{r.source_processor}</td>
                  <td className="mono small">{r.tracker_filename}</td>
                  <td><Badge value={r.status} /></td>
                  <td className="num">{r.totals?.rows ?? ''}</td>
                  <td className="num">{r.shadow_closes}</td>
                  <td><button className="small" onClick={() => open(r.id)}>Open</button></td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>

      {detail ? (
        <div className="card">
          <div className="spread">
            <h2>Run {detail.run.tracker_filename} · {detail.run.status}</h2>
            <button className="small" onClick={() => setDetail(null)}>Close</button>
          </div>
          <div className="row" style={{ marginBottom: 12 }}>
            <div className="tight"><button onClick={() => act(detail.run.id, 'validate')}>Validate</button></div>
            <div style={{ flex: '0 0 120px' }}><label>Month</label><input value={close.month} onChange={(e) => setClose({ ...close, month: e.target.value })} /></div>
            <div style={{ flex: '0 0 150px' }}><label>Tracker total USD</label><input value={close.source_total_usd} onChange={(e) => setClose({ ...close, source_total_usd: e.target.value })} /></div>
            <div className="tight"><button onClick={() => act(detail.run.id, 'shadow-close', { month: close.month, source_total_usd: close.source_total_usd })}>Shadow close</button></div>
            {isOwner ? <div className="tight"><button className="primary" onClick={() => act(detail.run.id, 'commit')}>Commit</button></div> : null}
            {isOwner && detail.run.status === 'committed' ? <div className="tight"><button className="danger" onClick={() => act(detail.run.id, 'rollback')}>Roll back</button></div> : null}
          </div>

          <h3>Rows</h3>
          <div className="table-wrap"><table>
            <thead><tr><th>#</th><th>Business</th><th>MID</th><th>Location</th><th>Status</th><th>Message</th></tr></thead>
            <tbody>
              {detail.rows.map((r) => (
                <tr key={r.row_no}>
                  <td>{r.row_no}</td>
                  <td>{r.normalized.business}</td>
                  <td className="mono">{r.normalized.mid}</td>
                  <td>{r.normalized.location || ''}</td>
                  <td><Badge value={r.match_status} /></td>
                  <td className="small">{r.message || ''}</td>
                </tr>
              ))}
            </tbody>
          </table></div>

          <h3>Shadow closes</h3>
          {detail.shadow_closes.length === 0 ? <Empty>None yet. Two are required before commit.</Empty> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Month</th><th className="num">Tracker</th><th className="num">System</th><th className="num">Delta</th><th>Note</th></tr></thead>
              <tbody>
                {detail.shadow_closes.map((s) => (
                  <tr key={s.id}>
                    <td>{s.month}</td>
                    <td className="num">{usd(s.source_total_cents)}</td>
                    <td className="num">{usd(s.system_total_cents)}</td>
                    <td className="num">{usd(s.delta_cents)}</td>
                    <td className="small">{s.note}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
        </div>
      ) : null}
    </Page>
  );
}
