'use client';

import { useEffect, useState } from 'react';
import { api, stamp } from '../../lib/api';
import { Page, Err, Ok, Empty, Badge, TableSkeleton } from '../ui';

export default function PortalsPage() {
  const [links, setLinks] = useState(null);
  const [businesses, setBusinesses] = useState([]);
  const [partners, setPartners] = useState([]);
  const [error, setError] = useState(null);
  const [ok, setOk] = useState(null);
  const [form, setForm] = useState({ kind: 'merchant', business_id: '', partner_id: '', expires_in_days: 14 });

  async function load() {
    try {
      setLinks(await api('/api/portals'));
      setError(null);
    } catch (err) { setError(err.message); }
  }
  useEffect(() => {
    load();
    api('/api/accounts').then((d) => {
      const seen = new Map();
      for (const a of d.accounts || []) if (a.business_id) seen.set(a.business_id, a.business_name || a.business_id);
      setBusinesses([...seen.entries()].map(([id, name]) => ({ id, name })));
    }).catch(() => {});
    api('/api/partners').then((d) => setPartners(d.partners)).catch(() => {});
  }, []);

  async function run(fn) {
    setError(null); setOk(null);
    try { await fn(); await load(); } catch (err) { setError(err.message); }
  }

  return (
    <Page
      title="Portal links"
      sub="Time-limited links for a merchant to see their own statements, or for a partner to submit a lead. A link never opens the rest of the book."
    >
      <Err error={error} />
      <Ok message={ok} />

      <div className="card">
        <h2>New link</h2>
        <div className="row">
          <div style={{ flex: '0 0 210px' }}><label>Kind</label>
            <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
              <option value="merchant">Merchant statements</option>
              <option value="partner_lead">Partner lead form</option>
            </select>
          </div>
          {form.kind === 'merchant' ? (
            <div style={{ flex: '1 1 240px' }}><label>Merchant</label>
              <select value={form.business_id} onChange={(e) => setForm({ ...form, business_id: e.target.value })}>
                <option value="">Pick a merchant</option>
                {businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </div>
          ) : (
            <div style={{ flex: '1 1 240px' }}><label>Partner</label>
              <select value={form.partner_id} onChange={(e) => setForm({ ...form, partner_id: e.target.value })}>
                <option value="">Pick a partner</option>
                {partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
          )}
          <div style={{ flex: '0 0 120px' }}><label>Days</label><input value={form.expires_in_days} onChange={(e) => setForm({ ...form, expires_in_days: e.target.value })} /></div>
          <div className="tight"><button onClick={() => run(async () => {
            const created = await api('/api/portals', {
              body: {
                kind: form.kind,
                business_id: form.business_id || undefined,
                partner_id: form.partner_id || undefined,
                expires_in_days: Number(form.expires_in_days),
              },
            });
            setOk(`Link created: ${created.url_path}`);
          })}>Create link</button></div>
        </div>
      </div>

      <div className="card">
        <h2>Links</h2>
        {!links ? <TableSkeleton /> : links.links.length === 0 ? <Empty>No links yet.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Kind</th><th>For</th><th>Scopes</th><th>Expires</th><th>State</th><th className="num">Visits</th><th>Path</th><th></th></tr></thead>
            <tbody>
              {links.links.map((l) => (
                <tr key={l.id}>
                  <td>{l.kind === 'merchant' ? 'Merchant' : 'Partner'}</td>
                  <td>{l.business_name || l.partner_name || '-'}</td>
                  <td className="small">{l.scopes.join(', ')}</td>
                  <td className="small">{stamp(l.expires_at)}</td>
                  <td><Badge value={l.state === 'active' ? 'active' : l.state === 'revoked' ? 'rejected' : 'superseded'} /></td>
                  <td className="num">{l.events}</td>
                  <td className="mono small"><a href={l.url_path} target="_blank" rel="noreferrer">{l.url_path}</a></td>
                  <td>{l.state === 'active' ? <button className="small" onClick={() => run(async () => {
                    await api(`/api/portals/${l.id}/revoke`, { method: 'POST' });
                    setOk('Link revoked.');
                  })}>Revoke</button> : null}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
        <p className="small muted">Open a link in a new tab to see exactly what the merchant or partner sees. Every visit is recorded against the link.</p>
      </div>
    </Page>
  );
}
