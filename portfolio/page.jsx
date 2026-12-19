'use client';

import { useEffect, useState } from 'react';
import { api, usd, stamp } from '../../lib/api';
import { Page, Err, Ok, Empty, Stat, Badge, TableSkeleton } from '../ui';

export default function PortfolioPage() {
  const [deals, setDeals] = useState(null);
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState(null);
  const [ok, setOk] = useState(null);
  const [form, setForm] = useState({ name: '', cost: '5000.00', liabilities: '1200.00', transfer_rights: 'Assignment of merchant agreements on close' });
  const [acct, setAcct] = useState({ anonymised_ref: '', group_name: '', processor: 'Alpha', m1: '', m2: '', m3: '', churned: false, terminal_units: 0 });

  async function load() {
    try {
      const d = await api('/api/portfolio/deals');
      setDeals(d);
      if (detail) setDetail(await api(`/api/portfolio/deals/${detail.deal.id}`));
      setError(null);
    } catch (err) { setError(err.message); }
  }
  useEffect(() => { load(); }, []);

  async function run(fn) {
    setError(null); setOk(null);
    try { await fn(); await load(); } catch (err) { setError(err.message); }
  }

  async function open(id) {
    try { setDetail(await api(`/api/portfolio/deals/${id}`)); } catch (err) { setError(err.message); }
  }

  const m = detail ? detail.metrics : null;

  return (
    <Page
      title="Portfolio acquisition"
      sub="A separate workspace for buying a book. Anonymised numbers only, valued on their own history, and nothing here reaches the live book."
    >
      <Err error={error} />
      <Ok message={ok} />

      <div className="card">
        <h2>Open a deal</h2>
        <div className="row">
          <div style={{ flex: '1 1 220px' }}><label>Name</label><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Northwind portfolio" /></div>
          <div style={{ flex: '0 0 130px' }}><label>Cost</label><input value={form.cost} onChange={(e) => setForm({ ...form, cost: e.target.value })} /></div>
          <div style={{ flex: '0 0 150px' }}><label>Terminal liability</label><input value={form.liabilities} onChange={(e) => setForm({ ...form, liabilities: e.target.value })} /></div>
          <div style={{ flex: '1 1 240px' }}><label>Transfer rights</label><input value={form.transfer_rights} onChange={(e) => setForm({ ...form, transfer_rights: e.target.value })} /></div>
          <div className="tight"><button onClick={() => run(async () => {
            await api('/api/portfolio/deals', { body: { name: form.name, acquisition_cost_usd: form.cost, terminal_liabilities_usd: form.liabilities, transfer_rights: form.transfer_rights } });
            setOk('Deal opened. Add anonymised accounts next.');
          })}>Open deal</button></div>
        </div>
      </div>

      <div className="card">
        <h2>Deals</h2>
        {!deals ? <TableSkeleton /> : deals.deals.length === 0 ? <Empty>No deals yet.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Name</th><th>Status</th><th className="num">Cost</th><th className="num">Accounts</th><th className="num">Monthly (3m avg)</th><th className="num">Annualised</th><th className="num">Payback</th><th className="num">Multiple</th><th></th></tr></thead>
            <tbody>
              {deals.deals.map((d) => (
                <tr key={d.id}>
                  <td>{d.name}</td>
                  <td><Badge value={d.status} /></td>
                  <td className="num">{usd(d.acquisition_cost_cents)}</td>
                  <td className="num">{d.metrics.accounts}</td>
                  <td className="num">{usd(d.metrics.trailing_avg_cents)}</td>
                  <td className="num">{usd(d.metrics.annualised_cents)}</td>
                  <td className="num">{d.metrics.payback_months === null ? '-' : `${d.metrics.payback_months} mo`}</td>
                  <td className="num">{d.metrics.multiple === null ? '-' : `${d.metrics.multiple}x`}</td>
                  <td><button className="small" onClick={() => open(d.id)}>Open</button></td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
        <p className="small muted">{deals ? deals.note : ''}</p>
      </div>

      {detail ? (
        <div className="card">
          <div className="spread">
            <h2 style={{ margin: 0 }}>{detail.deal.name}</h2>
            <span className="small"><Badge value={detail.deal.status} /> opened {stamp(detail.deal.created_at)}</span>
          </div>
          <div className="grid cols-4" style={{ marginTop: 10 }}>
            <Stat label="3-month average" value={usd(m.trailing_avg_cents)} hint="monthly residual" />
            <Stat label="Annualised" value={usd(m.annualised_cents)} hint="average x 12" />
            <Stat label="Churn" value={`${m.churn_pct}%`} hint={`${m.churned} of ${m.accounts} accounts`} />
            <Stat label="Terminal liability" value={usd(m.terminal_liabilities_cents)} hint={`${m.terminal_units} units in the field`} />
          </div>
          <h3>Monthly residual</h3>
          <div className="table-wrap"><table>
            <thead><tr><th>Month</th><th className="num">Residual</th><th className="num">Accounts paying</th></tr></thead>
            <tbody>
              {m.months.map((row) => (
                <tr key={row.month}><td>{row.month}</td><td className="num">{usd(row.residual_cents)}</td><td className="num">{row.accounts_paying}</td></tr>
              ))}
            </tbody>
          </table></div>

          <h3>Add an anonymised account</h3>
          <div className="row">
            <div style={{ flex: '0 0 120px' }}><label>Ref</label><input value={acct.anonymised_ref} onChange={(e) => setAcct({ ...acct, anonymised_ref: e.target.value })} placeholder="M-004" /></div>
            <div style={{ flex: '0 0 140px' }}><label>Group</label><input value={acct.group_name} onChange={(e) => setAcct({ ...acct, group_name: e.target.value })} /></div>
            <div style={{ flex: '0 0 110px' }}><label>Processor</label><input value={acct.processor} onChange={(e) => setAcct({ ...acct, processor: e.target.value })} /></div>
            <div style={{ flex: '0 0 100px' }}><label>2026-09</label><input value={acct.m1} onChange={(e) => setAcct({ ...acct, m1: e.target.value })} placeholder="100.00" /></div>
            <div style={{ flex: '0 0 100px' }}><label>2026-10</label><input value={acct.m2} onChange={(e) => setAcct({ ...acct, m2: e.target.value })} placeholder="120.00" /></div>
            <div style={{ flex: '0 0 100px' }}><label>2026-11</label><input value={acct.m3} onChange={(e) => setAcct({ ...acct, m3: e.target.value })} placeholder="140.00" /></div>
            <div style={{ flex: '0 0 90px' }}><label>Terminals</label><input value={acct.terminal_units} onChange={(e) => setAcct({ ...acct, terminal_units: e.target.value })} /></div>
            <div style={{ flex: '0 0 100px' }}><label>Churned</label>
              <select value={acct.churned ? 'yes' : 'no'} onChange={(e) => setAcct({ ...acct, churned: e.target.value === 'yes' })}>
                <option value="no">No</option>
                <option value="yes">Yes</option>
              </select>
            </div>
            <div className="tight"><button onClick={() => run(async () => {
              const cents = (v) => Math.round(Number(v || 0) * 100);
              await api(`/api/portfolio/deals/${detail.deal.id}/accounts`, {
                body: {
                  anonymised_ref: acct.anonymised_ref, group_name: acct.group_name, processor: acct.processor,
                  churned: acct.churned, terminal_units: Number(acct.terminal_units || 0),
                  monthly_cents: { '2026-09': cents(acct.m1), '2026-10': cents(acct.m2), '2026-11': cents(acct.m3) },
                },
              });
              setOk('Account added.');
              await open(detail.deal.id);
            })}>Add</button></div>
          </div>

          <h3>Accounts</h3>
          {detail.accounts.length === 0 ? <Empty>No accounts yet.</Empty> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Ref</th><th>Group</th><th>Processor</th><th className="num">Terminals</th><th>Churned</th><th>Verified</th><th></th></tr></thead>
              <tbody>
                {detail.accounts.map((a) => (
                  <tr key={a.id}>
                    <td className="mono">{a.anonymised_ref}</td>
                    <td>{a.group_name || '-'}</td>
                    <td>{a.processor || '-'}</td>
                    <td className="num">{a.terminal_units}</td>
                    <td>{a.churned ? 'yes' : 'no'}</td>
                    <td><Badge value={a.verified ? 'verified' : 'pending'} /></td>
                    <td>{!a.verified ? <button className="small" onClick={() => run(async () => {
                      await api(`/api/portfolio/deals/${detail.deal.id}/accounts/${a.id}/verify`, { method: 'POST' });
                      setOk('Account verified.');
                      await open(detail.deal.id);
                    })}>Verify</button> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}

          <div className="row" style={{ marginTop: 12 }}>
            <div className="tight"><button onClick={() => run(async () => {
              await api(`/api/portfolio/deals/${detail.deal.id}/decide`, { body: { decision: 'approve' } });
              setOk('Deal approved. Every account must be verified before it can be merged.');
              await open(detail.deal.id);
            })}>Approve</button></div>
            <div className="tight"><button onClick={() => run(async () => {
              await api(`/api/portfolio/deals/${detail.deal.id}/merge`, { method: 'POST' });
              setOk('Marked merged. The live book was not touched.');
              await open(detail.deal.id);
            })}>Mark merged</button></div>
          </div>
        </div>
      ) : null}
    </Page>
  );
}
