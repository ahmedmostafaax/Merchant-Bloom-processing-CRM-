'use client';

import { useEffect, useState } from 'react';
import { api, stamp } from '../../lib/api';
import { Page, Err, Empty, TableSkeleton } from '../ui';

export default function LeadsPage() {
  const [data, setData] = useState(null);
  const [partners, setPartners] = useState([]);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState('');
  const [form, setForm] = useState({ business_name: '', contact_name: '', email: '', phone: '', source: '', partner_id: '' });
  const [me, setMe] = useState(null);
  const [open, setOpen] = useState(null);
  const [move, setMove] = useState({ stage: '', reason: '' });

  async function load() {
    try { setData(await api('/api/leads')); } catch (err) { setError(err.message); }
  }
  useEffect(() => {
    api('/api/auth/me').then((d) => setMe(d.user)).catch(() => {});
    api('/api/partners').then((d) => setPartners(d.partners)).catch(() => {});
    load();
  }, []);

  async function create(e) {
    e.preventDefault(); setError(null); setMsg('');
    try {
      await api('/api/leads', { body: { ...form, partner_id: form.partner_id || null } });
      setMsg('Lead added at qualification.');
      setForm({ business_name: '', contact_name: '', email: '', phone: '', source: '', partner_id: '' });
      load();
    } catch (err) { setError(err.message); }
  }

  async function openLead(id) {
    try { setOpen(await api(`/api/leads/${id}`)); setMove({ stage: '', reason: '' }); } catch (err) { setError(err.message); }
  }

  async function advance(e) {
    e.preventDefault(); setError(null); setMsg('');
    try {
      await api(`/api/leads/${open.lead.id}/stage`, { body: move });
      setMsg('Stage recorded with its reason.');
      load();
      openLead(open.lead.id);
    } catch (err) { setError(err.message); }
  }

  const canWrite = me && (me.role === 'OWNER' || me.role === 'EDITOR');
  const stages = data?.stages || [];

  return (
    <Page title="Lead pipeline" sub="Qualification, documentation, submission, approval, installation, first settled sale, first matched residual. Every move keeps a reason.">
      <Err error={error} />
      {msg ? <div className="notice ok">{msg}</div> : null}

      {canWrite ? (
        <div className="card">
          <h2>Add a lead</h2>
          <form className="row" onSubmit={create}>
            <div><label>Business</label><input value={form.business_name} onChange={(e) => setForm({ ...form, business_name: e.target.value })} required /></div>
            <div><label>Contact</label><input value={form.contact_name} onChange={(e) => setForm({ ...form, contact_name: e.target.value })} /></div>
            <div><label>Source</label><input value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })} /></div>
            <div>
              <label>Partner</label>
              <select value={form.partner_id} onChange={(e) => setForm({ ...form, partner_id: e.target.value })}>
                <option value="">Direct</option>
                {partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
            <div className="tight"><button className="primary">Add</button></div>
          </form>
        </div>
      ) : null}

      <div className="card">
        <h2>Leads</h2>
        {!data ? <TableSkeleton /> : data.leads.length === 0 ? <Empty>No leads in your scope.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Business</th><th>Stage</th><th>Partner</th><th>Updated</th><th></th></tr></thead>
            <tbody>
              {data.leads.map((l) => (
                <tr key={l.id}>
                  <td>{l.business_name}</td>
                  <td><span className="badge info">{l.stage.replaceAll('_', ' ')}</span></td>
                  <td>{l.partner_name || 'Direct'}</td>
                  <td>{stamp(l.updated_at)}</td>
                  <td><button className="small" onClick={() => openLead(l.id)}>History</button></td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>

      {open ? (
        <div className="card">
          <div className="spread">
            <h2>{open.lead.business_name}</h2>
            <button className="small" onClick={() => setOpen(null)}>Close</button>
          </div>
          {canWrite ? (
            <form className="row" onSubmit={advance} style={{ marginBottom: 14 }}>
              <div>
                <label>Move to</label>
                <select value={move.stage} onChange={(e) => setMove({ ...move, stage: e.target.value })} required>
                  <option value="">Choose...</option>
                  {stages.filter((s) => s !== open.lead.stage).map((s) => <option key={s} value={s}>{s.replaceAll('_', ' ')}</option>)}
                </select>
              </div>
              <div style={{ flex: '2 1 240px' }}>
                <label>Reason</label>
                <input value={move.reason} onChange={(e) => setMove({ ...move, reason: e.target.value })} required placeholder="What changed" />
              </div>
              <div className="tight"><button className="primary">Record</button></div>
            </form>
          ) : null}
          <div className="table-wrap"><table>
            <thead><tr><th>When</th><th>From</th><th>To</th><th>Reason</th><th>By</th></tr></thead>
            <tbody>
              {open.history.map((h) => (
                <tr key={h.id}>
                  <td>{stamp(h.changed_at)}</td>
                  <td>{h.from_stage || '-'}</td>
                  <td>{h.to_stage}</td>
                  <td className="small">{h.reason}</td>
                  <td className="small">{h.changed_by || ''}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </div>
      ) : null}
    </Page>
  );
}
