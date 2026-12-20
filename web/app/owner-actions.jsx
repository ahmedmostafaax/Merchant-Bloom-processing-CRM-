'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api, usd } from '../lib/api';
import { Badge, Empty, Err, TableSkeleton } from './ui';

export default function OwnerActions() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try { setData(await api('/api/audits/owner-actions')); setError(null); } catch (err) { setError(err.message); }
  }
  useEffect(() => { load(); }, []);

  async function dismiss(key) {
    setBusy(true);
    try { await api('/api/audits/owner-actions/dismiss', { body: { action_key: key } }); await load(); } catch (err) { setError(err.message); }
    setBusy(false);
  }
  async function restore(key) {
    setBusy(true);
    try { await api('/api/audits/owner-actions/restore', { body: { action_key: key } }); await load(); } catch (err) { setError(err.message); }
    setBusy(false);
  }

  if (error) return <div className="card"><h2>Today</h2><Err error={error} /></div>;
  if (!data) return <div className="card"><h2>Today</h2><TableSkeleton /></div>;

  return (
    <div className="card">
      <div className="spread">
        <h2 style={{ margin: 0 }}>Today</h2>
        <span className="small muted">{data.total_actions} item(s) · {usd(data.total_amount_cents)} at stake</span>
      </div>
      {data.actions.length === 0 ? <Empty>Nothing needs you right now.</Empty> : (
        <div className="table-wrap"><table>
          <thead><tr><th></th><th>What</th><th className="num">Count</th><th className="num">Money</th><th>Where</th><th></th></tr></thead>
          <tbody>
            {data.actions.map((a) => (
              <tr key={a.key}>
                <td><Badge value={a.severity} /></td>
                <td>{a.title}<div className="small muted">{a.detail}</div></td>
                <td className="num">{a.count}</td>
                <td className="num">{a.amount_cents ? usd(a.amount_cents) : ''}</td>
                <td><Link className="small" href={a.href}>Open</Link></td>
                <td><button className="small" disabled={busy} title="Hides this reminder until tomorrow. The record behind it stays until it is fixed." onClick={() => dismiss(a.key)}>Hide for today</button></td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      {data.dismissed.length ? (
        <p className="small muted">
          Hidden for now: {data.dismissed.map((d) => (
            <button key={d.action_key} className="small" style={{ marginRight: 6 }} onClick={() => restore(d.action_key)}>{d.action_key} (restore)</button>
          ))}
        </p>
      ) : null}
      <p className="small muted">Hiding an item only hides the reminder. The record behind it stays until someone fixes it.</p>
    </div>
  );
}
