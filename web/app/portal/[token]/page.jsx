'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import { api, usd, day } from '../../../lib/api';

export default function PublicPortal() {
  const { token } = useParams();
  const [info, setInfo] = useState(null);
  const [months, setMonths] = useState(null);
  const [documents, setDocuments] = useState(null);
  const [error, setError] = useState(null);
  const [sent, setSent] = useState(null);
  const [lead, setLead] = useState({ business_name: '', contact_name: '', email: '', phone: '' });

  useEffect(() => {
    api(`/api/portal/${token}`).then(setInfo).catch((err) => setError(err.message));
  }, [token]);

  useEffect(() => {
    if (!info) return;
    if (info.kind !== 'merchant') return;
    if (info.scopes.includes('statements')) api(`/api/portal/${token}/statements`).then(setMonths).catch(() => {});
    if (info.scopes.includes('documents')) api(`/api/portal/${token}/documents`).then(setDocuments).catch(() => {});
  }, [info, token]);

  async function submitLead(e) {
    e.preventDefault();
    setError(null);
    try {
      const r = await api(`/api/portal/${token}/leads`, { body: lead });
      setSent(r.lead);
      setLead({ business_name: '', contact_name: '', email: '', phone: '' });
    } catch (err) { setError(err.message); }
  }

  return (
    <div className="login-wrap">
      <div className="card" style={{ width: '100%', maxWidth: 720 }}>
        <div style={{ marginBottom: 12 }}>
          <div style={{ fontWeight: 700, fontSize: 16, color: '#12352f' }}>Merchant Bloom</div>
          <small className="muted">{info ? (info.kind === 'merchant' ? 'Merchant portal' : 'Partner lead form') : 'Opening your link...'}</small>
        </div>

        {error ? <div className="notice err">{error}</div> : null}
        {!info && !error ? (
          <div aria-busy="true">
            <span className="skel" style={{ width: '55%', height: 22, borderRadius: 6 }} />
            <div style={{ height: 12 }} />
            <span className="skel" style={{ width: '80%', height: 11, borderRadius: 5 }} />
            <div style={{ height: 18 }} />
            <div className="skel-table">
              {[0, 1, 2].map((r) => (
                <div className="skel-row" key={r}>{[4, 2, 3].map((w, c) => <span key={c} style={{ flex: `${w} 1 0`, minWidth: 0 }}><span className="skel" style={{ width: '100%', height: 12, borderRadius: 6 }} /></span>)}</div>
              ))}
            </div>
          </div>
        ) : null}

        {info && info.kind === 'merchant' ? (
          <>
            <h1 className="page-title" style={{ fontSize: 22 }}>{info.business ? info.business.name : 'Your account'}</h1>
            <p className="page-sub">Your own statements. Nothing else in the book is visible on this link.</p>

            <h2>Statements by month</h2>
            {!months ? <div className="skel-table">{[0, 1, 2].map((r) => <div className="skel-row" key={r}>{[3, 2, 2].map((w, c) => <span key={c} style={{ flex: `${w} 1 0`, minWidth: 0 }}><span className="skel" style={{ width: '100%', height: 12, borderRadius: 6 }} /></span>)}</div>)}</div> : months.months.length === 0 ? (
              <div className="muted small">No statements posted yet.</div>
            ) : (
              <div className="table-wrap"><table>
                <thead><tr><th>Month</th><th className="num">Lines</th><th className="num">Net residual</th></tr></thead>
                <tbody>
                  {months.months.map((m) => (
                    <tr key={m.month}><td>{m.month}</td><td className="num">{m.lines}</td><td className="num">{usd(m.net_cents)}</td></tr>
                  ))}
                </tbody>
              </table></div>
            )}

            {info.scopes.includes('documents') ? (
              <>
                <h2>Documents on file</h2>
                {!documents ? <div className="skel-table">{[0, 1].map((r) => <div className="skel-row" key={r}>{[4, 2, 2, 3].map((w, c) => <span key={c} style={{ flex: `${w} 1 0`, minWidth: 0 }}><span className="skel" style={{ width: '100%', height: 12, borderRadius: 6 }} /></span>)}</div>)}</div> : documents.documents.length === 0 ? (
                  <div className="muted small">No documents yet.</div>
                ) : (
                  <div className="table-wrap"><table>
                    <thead><tr><th>Name</th><th>Type</th><th className="num">Size</th><th>Added</th></tr></thead>
                    <tbody>
                      {documents.documents.map((d) => (
                        <tr key={d.name}>
                          <td>{d.name}</td><td className="small">{d.mime_type}</td>
                          <td className="num">{Math.round(Number(d.byte_size) / 100) / 10} KB</td>
                          <td className="small">{day(d.created_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table></div>
                )}
              </>
            ) : null}
          </>
        ) : null}

        {info && info.kind === 'partner_lead' ? (
          <>
            <h1 className="page-title" style={{ fontSize: 22 }}>Submit a merchant lead</h1>
            <p className="page-sub">{info.partner ? info.partner.name : 'Partner'} referral to Merchant Bloom. You can submit a lead here; the rest of the book stays closed.</p>
            {sent ? <div className="notice ok">Thanks. {sent.business_name} is in the pipeline.</div> : null}
            <form onSubmit={submitLead}>
              <label>Business name</label>
              <input value={lead.business_name} onChange={(e) => setLead({ ...lead, business_name: e.target.value })} required />
              <label>Contact name</label>
              <input value={lead.contact_name} onChange={(e) => setLead({ ...lead, contact_name: e.target.value })} />
              <label>Email</label>
              <input value={lead.email} onChange={(e) => setLead({ ...lead, email: e.target.value })} />
              <label>Phone</label>
              <input value={lead.phone} onChange={(e) => setLead({ ...lead, phone: e.target.value })} />
              <div style={{ marginTop: 12 }}><button type="submit">Submit lead</button></div>
            </form>
          </>
        ) : null}
      </div>
    </div>
  );
}
