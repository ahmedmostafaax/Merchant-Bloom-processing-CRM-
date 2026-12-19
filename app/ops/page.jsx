'use client';

import { useEffect, useState } from 'react';
import { api, stamp } from '../../lib/api';
import { Page, Err, Empty, Badge, TableSkeleton } from '../ui';

export default function OpsPage() {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState('');
  const [subs, setSubs] = useState([{ name: '', purpose: '', cost: '', renewal: '' }]);

  async function load() {
    try {
      setStatus(await api('/api/ops/status'));
      const s = await api('/api/ops/subscriptions');
      if (s.subscriptions?.length) setSubs(s.subscriptions);
      setError(null);
    } catch (err) { setError(err.message); }
  }
  useEffect(() => { load(); }, []);

  async function recordBackup() {
    setError(null); setMsg('');
    try {
      await api('/api/ops/checks', { body: { kind: 'backup', ok: true, detail: 'verified dump' } });
      setMsg('Backup check recorded.');
      load();
    } catch (err) { setError(err.message); }
  }

  async function saveSubs(e) {
    e.preventDefault(); setError(null); setMsg('');
    try {
      await api('/api/ops/subscriptions', { method: 'PUT', body: { subscriptions: subs.filter((s) => s.name) } });
      setMsg('Subscriptions saved.');
      load();
    } catch (err) { setError(err.message); }
  }

  return (
    <Page title="Operations" sub="Health, warnings, recovery targets and the subscriptions behind the pilot.">
      <Err error={error} />
      {msg ? <div className="notice ok">{msg}</div> : null}
      {!status ? <TableSkeleton /> : (
        <>
          <div className="grid cols-3">
            <div className="stat">
              <div className="label">Status</div>
              <div className="value">{status.ok ? 'Healthy' : 'Attention'}</div>
              <div className="hint">database {status.db_ok ? 'reachable' : 'unreachable'} · up {Math.round(status.uptime_seconds / 60)} min</div>
            </div>
            <div className="stat">
              <div className="label">Last backup</div>
              <div className="value">{status.last_backup_at ? stamp(status.last_backup_at) : 'none recorded'}</div>
              <div className="hint">RTO {status.recovery_targets.rto_hours}h · RPO {status.recovery_targets.rpo_hours}h</div>
            </div>
            <div className="stat">
              <div className="label">Open items</div>
              <div className="value">{status.counts ? status.counts.open_exceptions + status.counts.open_holds + status.counts.open_cases : '-'}</div>
              <div className="hint">exceptions + holds + cases</div>
            </div>
          </div>

          <div className="card" style={{ marginTop: 16 }}>
            <div className="spread">
              <h2 style={{ margin: 0 }}>Warnings</h2>
              <button className="small" onClick={recordBackup}>Record a backup check</button>
            </div>
            {status.warnings.length === 0 ? <Empty>Nothing needs attention.</Empty> : (
              <ul className="small" style={{ margin: '8px 0 0 16px' }}>{status.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
            )}
          </div>

          <div className="card">
            <h2>Recent checks</h2>
            {status.checks.length === 0 ? <Empty>No checks recorded yet.</Empty> : (
              <div className="table-wrap"><table>
                <thead><tr><th>When</th><th>Kind</th><th>Result</th><th>Detail</th></tr></thead>
                <tbody>
                  {status.checks.map((c, i) => (
                    <tr key={i}><td className="small">{stamp(c.at)}</td><td>{c.kind}</td><td><Badge value={c.ok ? 'ok' : 'bad'} /></td><td className="small">{c.detail}</td></tr>
                  ))}
                </tbody>
              </table></div>
            )}
          </div>

          <div className="card">
            <h2>Subscriptions</h2>
            <form onSubmit={saveSubs}>
              {subs.map((s, i) => (
                <div className="row" key={i} style={{ marginBottom: 8 }}>
                  <div><label>Name</label><input value={s.name} onChange={(e) => setSubs(subs.map((x, j) => j === i ? { ...x, name: e.target.value } : x))} /></div>
                  <div><label>Purpose</label><input value={s.purpose} onChange={(e) => setSubs(subs.map((x, j) => j === i ? { ...x, purpose: e.target.value } : x))} /></div>
                  <div><label>Cost</label><input value={s.cost} onChange={(e) => setSubs(subs.map((x, j) => j === i ? { ...x, cost: e.target.value } : x))} /></div>
                  <div><label>Renewal</label><input value={s.renewal} onChange={(e) => setSubs(subs.map((x, j) => j === i ? { ...x, renewal: e.target.value } : x))} /></div>
                </div>
              ))}
              <div className="row">
                <div className="tight"><button type="button" onClick={() => setSubs([...subs, { name: '', purpose: '', cost: '', renewal: '' }])}>Add row</button></div>
                <div className="tight"><button className="primary">Save</button></div>
              </div>
            </form>
          </div>
        </>
      )}
    </Page>
  );
}
