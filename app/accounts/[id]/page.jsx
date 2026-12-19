'use client';

import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { api, pct, day, usd } from '../../../lib/api';
import { Page, Err, Empty, Badge, Money, TableSkeleton } from '../../ui';

export default function AccountDetail() {
  const { id } = useParams();
  const router = useRouter();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [me, setMe] = useState(null);
  const [partners, setPartners] = useState([]);
  const [assign, setAssign] = useState({ partner_id: '', split_pct: '', effective_from: new Date().toISOString().slice(0, 10) });
  const [msg, setMsg] = useState('');
  const [residuals, setResiduals] = useState(null);

  async function load() {
    try {
      const d = await api(`/api/accounts/${id}`);
      setData(d);
      setError(null);
      const r = await api(`/api/residuals?mid=${encodeURIComponent(d.account.mid || '')}&processor=${encodeURIComponent(d.account.processor || '')}`);
      setResiduals(r);
    } catch (err) { setError(err.message); }
  }

  useEffect(() => {
    api('/api/auth/me').then((d) => setMe(d.user)).catch(() => {});
    api('/api/partners').then((d) => setPartners(d.partners)).catch(() => {});
    load();
  }, [id]);

  async function submitAssignment(e) {
    e.preventDefault();
    setMsg('');
    try {
      await api(`/api/accounts/${id}/assignments`, {
        body: { partner_id: assign.partner_id, split_pct: Number(assign.split_pct), effective_from: assign.effective_from },
      });
      setMsg('Assignment saved. The previous term was closed, not deleted.');
      load();
    } catch (err) { setError(err.message); }
  }

  if (error && !data) return <Page title="Account"><Err error={error} /></Page>;
  if (!data) return <Page title="Account"><TableSkeleton /></Page>;

  const a = data.account;
  const isOwner = me?.role === 'OWNER';

  return (
    <Page
      title={`${a.business_name} · ${a.location_name || 'location'}`}
      sub={`${a.processor ? `${a.processor} MID ${a.mid}` : 'MID hidden for your role'} · ${a.status}`}
      actions={<button onClick={() => router.push('/accounts')}>Back to list</button>}
    >
      <Err error={error} />
      {msg ? <div className="notice ok">{msg}</div> : null}

      <div className="grid cols-3">
        <div className="card">
          <h2>Account</h2>
          <div className="table-wrap"><table><tbody>
            <tr><th>Processor</th><td>{a.processor || <span className="muted">hidden</span>}</td></tr>
            <tr><th>MID</th><td className="mono">{a.mid || <span className="muted">hidden</span>}</td></tr>
            <tr><th>Status</th><td><Badge value={a.status} /></td></tr>
            <tr><th>Opened</th><td>{day(a.opened_on) || '-'}</td></tr>
            <tr><th>House approved</th><td>{a.house_approved ? 'yes' : 'no'}</td></tr>
            <tr><th>Partner</th><td>{a.partner_name || <span className="badge warn">unassigned</span>}</td></tr>
            <tr><th>Split</th><td>{a.split_pct ? pct(a.split_pct) : '-'}</td></tr>
            <tr><th>Effective</th><td>{day(a.effective_from) || '-'}</td></tr>
          </tbody></table></div>
        </div>

        <div className="card">
          <h2>Assignment history</h2>
          <div className="table-wrap"><table>
            <thead><tr><th>Partner</th><th className="num">Split</th><th>From</th><th>To</th><th>Source</th></tr></thead>
            <tbody>
              {data.assignment_history.map((h) => (
                <tr key={h.id}>
                  <td>{h.partner_name}</td>
                  <td className="num">{pct(h.split_pct)}</td>
                  <td>{day(h.effective_from)}</td>
                  <td>{day(h.effective_to) || <span className="badge ok">current</span>}</td>
                  <td className="tag">{h.source}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
          {isOwner ? (
            <form onSubmit={submitAssignment} style={{ marginTop: 12 }}>
              <h3>Change partner or split</h3>
              <div className="row">
                <div>
                  <label>Partner</label>
                  <select value={assign.partner_id} onChange={(e) => setAssign({ ...assign, partner_id: e.target.value })} required>
                    <option value="">Choose...</option>
                    {partners.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.kind})</option>)}
                  </select>
                </div>
                <div>
                  <label>Split %</label>
                  <input type="number" step="0.01" value={assign.split_pct} onChange={(e) => setAssign({ ...assign, split_pct: e.target.value })} required />
                </div>
                <div>
                  <label>Effective from</label>
                  <input type="date" value={assign.effective_from} onChange={(e) => setAssign({ ...assign, effective_from: e.target.value })} required />
                </div>
                <div className="tight"><button className="primary">Save</button></div>
              </div>
              <p className="small muted" style={{ marginTop: 6 }}>
                A change must start after the current term began. The old term is closed the day before.
              </p>
            </form>
          ) : null}
        </div>

        <div className="card">
          <h2>Terminals</h2>
          {data.terminals.length === 0 ? <Empty>No terminals recorded.</Empty> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Serial</th><th>Model</th><th>Status</th><th>Installed</th></tr></thead>
              <tbody>
                {data.terminals.map((t) => (
                  <tr key={t.id}><td className="mono">{t.serial}</td><td>{t.model}</td><td><Badge value={t.status} /></td><td>{day(t.installed_on)}</td></tr>
                ))}
              </tbody>
            </table></div>
          )}

          {data.business ? (
            <>
              <h3>Legal owner</h3>
              <p className="small" style={{ margin: 0 }}>
                {data.business.legal_owner} · {data.business.entity_type}
                {data.business.tax_id_last4 ? ` · tax ID ends ${data.business.tax_id_last4}` : ''}
              </p>
              <h3>Contacts</h3>
              {data.contacts.map((c) => (
                <div key={c.id} className="small">{c.name} · {c.role} · {c.email}</div>
              ))}
              <h3>Locations</h3>
              {data.locations.map((l) => (
                <div key={l.id} className="small">{l.name} · {l.city}, {l.region}</div>
              ))}
            </>
          ) : null}
        </div>
      </div>

      <div className="card">
        <h2>Residual lines on this MID</h2>
        {!residuals ? <TableSkeleton /> : residuals.lines.length === 0 ? <Empty>No residual lines posted yet.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Month</th><th>Line</th><th>Kind</th><th className="num">Net</th><th>Partner</th><th className="num">Split</th></tr></thead>
            <tbody>
              {residuals.lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.month}</td>
                  <td className="mono">{l.source_line_id}</td>
                  <td><Badge value={l.kind} /></td>
                  <td className="num"><Money cents={l.net_cents} /></td>
                  <td>{l.partner_name || '-'}</td>
                  <td className="num">{l.split_pct ? pct(l.split_pct) : ''}</td>
                </tr>
              ))}
              <tr><th colSpan={3}>Total</th><th className="num">{usd(residuals.total_cents)}</th><th colSpan={2}></th></tr>
            </tbody>
          </table></div>
        )}
      </div>
    </Page>
  );
}
