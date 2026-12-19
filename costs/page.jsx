'use client';

import { useEffect, useState } from 'react';
import { api, usd, day, pct } from '../../lib/api';
import { Page, Err, Ok, Empty, Stat, TableSkeleton } from '../ui';

export default function CostsPage() {
  const [month, setMonth] = useState('2026-11');
  const [summary, setSummary] = useState(null);
  const [costs, setCosts] = useState([]);
  const [exits, setExits] = useState(null);
  const [locations, setLocations] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [error, setError] = useState(null);
  const [ok, setOk] = useState(null);
  const [form, setForm] = useState({ location_id: '', processing_account_id: '', kind: 'support_time', amount: '50.00', minutes: 30, at: '2026-11-15', note: '' });
  const [exitForm, setExitForm] = useState({ processing_account_id: '', reason: '', outcome: 'lost', at: '2026-11-30', notes: '' });

  async function load() {
    try {
      const [s, c, e] = await Promise.all([
        api(`/api/costs/summary?month=${month}`),
        api(`/api/costs?month=${month}`),
        api('/api/costs/exits'),
      ]);
      setSummary(s); setCosts(c.costs); setExits(e); setError(null);
    } catch (err) { setError(err.message); }
  }
  useEffect(() => { load(); }, [month]);
  useEffect(() => {
    api('/api/accounts').then((d) => {
      setAccounts(d.accounts || []);
      const seen = new Map();
      for (const a of d.accounts || []) if (a.location_id && a.location_name) seen.set(a.location_id, a.location_name);
      setLocations([...seen.entries()].map(([id, name]) => ({ id, name })));
    }).catch(() => {});
  }, []);

  async function run(fn) {
    setError(null); setOk(null);
    try { await fn(); await load(); } catch (err) { setError(err.message); }
  }

  return (
    <Page
      title="Service cost and churn"
      sub="What each location cost to keep, against the income it protected, and why merchants actually left."
      actions={<div style={{ flex: '0 0 120px' }}><input value={month} onChange={(e) => setMonth(e.target.value)} /></div>}
    >
      <Err error={error} />
      <Ok message={ok} />

      <div className="grid cols-4">
        <Stat label="Income booked" value={summary ? usd(summary.totals.income_cents) : '-'} hint={month} />
        <Stat label="Service cost" value={summary ? usd(summary.totals.cost_cents) : '-'} hint={summary ? `${summary.entries} entr${summary.entries === 1 ? 'y' : 'ies'}` : ''} />
        <Stat label="Net after service" value={summary ? usd(summary.totals.net_cents) : '-'} hint="income minus service cost" />
        <Stat label="Cost share" value={summary ? pct(summary.totals.cost_share_pct) : '-'} hint="of the income it protected" />
      </div>

      <div className="card">
        <h2>By location</h2>
        {!summary ? <TableSkeleton /> : summary.locations.length === 0 ? <Empty>No income or cost recorded for {month}.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Location</th><th className="num">Merchants</th><th className="num">Income</th><th className="num">Cost</th><th className="num">Net</th><th className="num">Cost share</th><th className="num">Cost / merchant</th><th className="num">Minutes</th></tr></thead>
            <tbody>
              {summary.locations.map((l) => (
                <tr key={l.location_id || l.location_name}>
                  <td>{l.location_name}</td>
                  <td className="num">{l.merchants}</td>
                  <td className="num">{usd(l.income_cents)}</td>
                  <td className="num">{usd(l.cost_cents)}</td>
                  <td className="num">{usd(l.net_cents)}</td>
                  <td className="num">{l.cost_share_pct === null ? '-' : pct(l.cost_share_pct)}</td>
                  <td className="num">{l.cost_per_merchant_cents === null ? '-' : usd(l.cost_per_merchant_cents)}</td>
                  <td className="num">{l.minutes || ''}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
        {summary && Object.keys(summary.by_kind).length ? (
          <p className="small muted">By kind: {Object.entries(summary.by_kind).map(([k, v]) => `${k.replace(/_/g, ' ')} ${usd(v)}`).join(' · ')}</p>
        ) : null}
      </div>

      <div className="card">
        <h2>Record a service cost</h2>
        <div className="row">
          <div style={{ flex: '0 0 150px' }}><label>Location</label>
            <select value={form.location_id} onChange={(e) => setForm({ ...form, location_id: e.target.value })}>
              <option value="">Pick a location</option>
              {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </div>
          <div style={{ flex: '0 0 190px' }}><label>Or merchant</label>
            <select value={form.processing_account_id} onChange={(e) => setForm({ ...form, processing_account_id: e.target.value })}>
              <option value="">No specific merchant</option>
              {accounts.slice(0, 60).map((a) => <option key={a.id} value={a.id}>{a.business_name} · {a.processor} {a.mid}</option>)}
            </select>
          </div>
          <div style={{ flex: '0 0 150px' }}><label>Kind</label>
            <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
              <option value="support_time">Support time</option>
              <option value="terminal_subsidy">Terminal subsidy</option>
              <option value="return">Return</option>
              <option value="freight">Freight</option>
              <option value="other">Other</option>
            </select>
          </div>
          <div style={{ flex: '0 0 110px' }}><label>Amount</label><input value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></div>
          <div style={{ flex: '0 0 90px' }}><label>Minutes</label><input value={form.minutes} onChange={(e) => setForm({ ...form, minutes: e.target.value })} /></div>
          <div style={{ flex: '0 0 130px' }}><label>Date</label><input value={form.at} onChange={(e) => setForm({ ...form, at: e.target.value })} /></div>
          <div style={{ flex: '1 1 160px' }}><label>Note</label><input value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></div>
          <div className="tight"><button onClick={() => run(async () => {
            await api('/api/costs', {
              body: {
                location_id: form.location_id || undefined,
                processing_account_id: form.processing_account_id || undefined,
                kind: form.kind, amount_usd: form.amount,
                minutes: form.minutes === '' ? undefined : Number(form.minutes),
                at: form.at, note: form.note,
              },
            });
            setOk('Cost recorded against the location.');
          })}>Save cost</button></div>
        </div>
        {costs.length === 0 ? <Empty>No costs recorded for {month}.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Date</th><th>Location</th><th>Merchant</th><th>Kind</th><th className="num">Amount</th><th className="num">Minutes</th><th>Note</th></tr></thead>
            <tbody>
              {costs.map((c) => (
                <tr key={c.id}>
                  <td>{day(c.at)}</td>
                  <td>{c.location_name || '-'}</td>
                  <td className="small">{c.business_name ? `${c.business_name} · ${c.mid}` : '-'}</td>
                  <td>{c.kind}</td>
                  <td className="num">{usd(c.amount_cents)}</td>
                  <td className="num">{c.minutes || ''}</td>
                  <td className="small">{c.note || ''}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>

      <div className="card">
        <h2>Merchants who left, and why</h2>
        <div className="row">
          <div style={{ flex: '1 1 240px' }}><label>Merchant</label>
            <select value={exitForm.processing_account_id} onChange={(e) => setExitForm({ ...exitForm, processing_account_id: e.target.value })}>
              <option value="">Pick an account</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.business_name} · {a.processor} {a.mid}</option>)}
            </select>
          </div>
          <div style={{ flex: '0 0 170px' }}><label>Reason</label><input value={exitForm.reason} onChange={(e) => setExitForm({ ...exitForm, reason: e.target.value })} placeholder="closed location" /></div>
          <div style={{ flex: '0 0 130px' }}><label>Outcome</label>
            <select value={exitForm.outcome} onChange={(e) => setExitForm({ ...exitForm, outcome: e.target.value })}>
              <option value="lost">Lost</option>
              <option value="saved">Saved</option>
              <option value="moved">Moved to another processor</option>
            </select>
          </div>
          <div style={{ flex: '0 0 130px' }}><label>Date</label><input value={exitForm.at} onChange={(e) => setExitForm({ ...exitForm, at: e.target.value })} /></div>
          <div style={{ flex: '1 1 160px' }}><label>Notes</label><input value={exitForm.notes} onChange={(e) => setExitForm({ ...exitForm, notes: e.target.value })} /></div>
          <div className="tight"><button onClick={() => run(async () => {
            await api('/api/costs/exits', { body: exitForm });
            setOk('Exit recorded.');
          })}>Record exit</button></div>
        </div>
        {!exits ? <TableSkeleton /> : exits.exits.length === 0 ? <Empty>No exits recorded.</Empty> : (
          <>
            <p className="small muted">
              By reason: {Object.entries(exits.by_reason).map(([k, v]) => `${k} (${v})`).join(' · ')} · by outcome: {Object.entries(exits.by_outcome).map(([k, v]) => `${k} (${v})`).join(' · ')}
            </p>
            <div className="table-wrap"><table>
              <thead><tr><th>Date</th><th>Merchant</th><th>Location</th><th>Reason</th><th>Outcome</th><th>Notes</th></tr></thead>
              <tbody>
                {exits.exits.map((e) => (
                  <tr key={e.id}>
                    <td>{day(e.at)}</td>
                    <td>{e.business_name} <span className="mono small">{e.mid}</span></td>
                    <td>{e.location_name || '-'}</td>
                    <td>{e.reason}</td>
                    <td>{e.outcome}</td>
                    <td className="small">{e.notes || ''}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          </>
        )}
      </div>
    </Page>
  );
}
