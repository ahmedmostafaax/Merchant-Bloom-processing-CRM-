'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { api, pct, day } from '../../lib/api';
import { Page, Err, Empty, Badge, TableSkeleton } from '../ui';

export default function AccountsPage() {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState(null);
  const [error, setError] = useState(null);
  const [me, setMe] = useState(null);
  const [partners, setPartners] = useState([]);
  const [msg, setMsg] = useState('');
  const [showNew, setShowNew] = useState(false);
  const [form, setForm] = useState({
    business_name: '', legal_owner_name: '', location_name: '', city: '', region: '',
    processor: '', mid: '', partner_id: '', split_pct: '', opened_on: '',
  });

  async function load(query = q) {
    try {
      const d = await api(`/api/accounts${query ? `?q=${encodeURIComponent(query)}` : ''}`);
      setRows(d.accounts);
      setError(null);
    } catch (err) { setError(err.message); }
  }

  useEffect(() => {
    api('/api/auth/me').then((d) => setMe(d.user)).catch(() => {});
    api('/api/partners').then((d) => setPartners(d.partners)).catch(() => {});
    load('');
  }, []);

  const canWrite = me && (me.role === 'OWNER' || me.role === 'EDITOR');

  async function createAccount(e) {
    e.preventDefault();
    setError(null); setMsg('');
    try {
      await api('/api/accounts', {
        body: {
          business_name: form.business_name,
          legal_owner_name: form.legal_owner_name || null,
          location_name: form.location_name || null,
          city: form.city || null,
          region: form.region || null,
          processor: form.processor,
          mid: form.mid,
          opened_on: form.opened_on || null,
          account_status: 'active',
          assignment: form.partner_id ? { partner_id: form.partner_id, split_pct: Number(form.split_pct || 0) } : null,
        },
      });
      setMsg('Merchant entered. The MID is stored exactly as typed, leading zeros included.');
      setForm({ business_name: '', legal_owner_name: '', location_name: '', city: '', region: '', processor: '', mid: '', partner_id: '', split_pct: '', opened_on: '' });
      setShowNew(false);
      load(q);
    } catch (err) { setError(err.message); }
  }

  const canExport = me && me.role !== 'REFERRAL';

  return (
    <Page
      title="Merchants & MIDs"
      sub="One merchant can hold several locations and several processor MIDs. You only see the accounts your role is scoped to."
      actions={<>
        {canWrite ? <button onClick={() => setShowNew(!showNew)}>{showNew ? 'Close form' : 'Add merchant'}</button> : null}
        {canExport ? <a className="btn" href="/api/accounts/export.csv">Export CSV</a> : null}
      </>}
    >
      <Err error={error} />
      {msg ? <div className="notice ok">{msg}</div> : null}

      {showNew && canWrite ? (
        <div className="card">
          <h2>Enter a merchant once</h2>
          <form onSubmit={createAccount}>
            <div className="row">
              <div><label>Business (legal name)</label><input value={form.business_name} onChange={(e) => setForm({ ...form, business_name: e.target.value })} required /></div>
              <div><label>Legal owner</label><input value={form.legal_owner_name} onChange={(e) => setForm({ ...form, legal_owner_name: e.target.value })} placeholder="Optional" /></div>
              <div><label>Location</label><input value={form.location_name} onChange={(e) => setForm({ ...form, location_name: e.target.value })} placeholder="Main" /></div>
            </div>
            <div className="row" style={{ marginTop: 8 }}>
              <div><label>City</label><input value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} /></div>
              <div><label>Region</label><input value={form.region} onChange={(e) => setForm({ ...form, region: e.target.value })} /></div>
              <div><label>Processor</label><input value={form.processor} onChange={(e) => setForm({ ...form, processor: e.target.value })} placeholder="Alpha" required /></div>
              <div><label>MID (text)</label><input value={form.mid} onChange={(e) => setForm({ ...form, mid: e.target.value })} placeholder="001" required /></div>
            </div>
            <div className="row" style={{ marginTop: 8 }}>
              <div>
                <label>Partner</label>
                <select value={form.partner_id} onChange={(e) => setForm({ ...form, partner_id: e.target.value })}>
                  <option value="">Unassigned</option>
                  {partners.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.kind})</option>)}
                </select>
              </div>
              <div><label>Split %</label><input type="number" step="0.01" value={form.split_pct} onChange={(e) => setForm({ ...form, split_pct: e.target.value })} /></div>
              <div><label>Opened</label><input type="date" value={form.opened_on} onChange={(e) => setForm({ ...form, opened_on: e.target.value })} /></div>
              <div className="tight"><button className="primary">Save merchant</button></div>
            </div>
          </form>
        </div>
      ) : null}
      <div className="card">
        <form className="row" onSubmit={(e) => { e.preventDefault(); load(q); }}>
          <div style={{ flex: '3 1 260px' }}>
            <label>Search</label>
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="MID, processor, business, location or partner" />
          </div>
          <div className="tight"><button className="primary">Search</button></div>
          <div className="tight"><button type="button" onClick={() => { setQ(''); load(''); }}>Clear</button></div>
        </form>
      </div>

      <Err error={error} />

      <div className="card">
        {!rows ? <TableSkeleton /> : rows.length === 0 ? <Empty>No accounts in your scope.</Empty> : (
          <div className="table-wrap"><table>
            <thead>
              <tr>
                <th>Processor</th><th>MID</th><th>Business</th><th>Location</th>
                <th>Partner</th><th className="num">Split</th><th>Status</th><th>Since</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <tr key={a.id}>
                  <td>{a.processor || <span className="muted">hidden</span>}</td>
                  <td className="mono">{a.mid || <span className="muted">hidden</span>}</td>
                  <td><Link href={`/accounts/${a.id}`}>{a.business_name}</Link></td>
                  <td>{a.location_name}</td>
                  <td>{a.partner_name || <span className="badge warn">unassigned</span>}</td>
                  <td className="num">{a.split_pct ? pct(a.split_pct) : ''}</td>
                  <td><Badge value={a.status} /></td>
                  <td>{day(a.effective_from)}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
        {rows ? <p className="small muted" style={{ marginTop: 10 }}>{rows.length} account(s) in scope.</p> : null}
      </div>
    </Page>
  );
}
