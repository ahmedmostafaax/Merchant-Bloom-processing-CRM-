'use client';

import { useEffect, useState } from 'react';
import { api, usd, stamp } from '../../lib/api';
import { Page, Err, Empty, Badge, Money, TableSkeleton, Spinner } from '../ui';

export default function DepositsPage() {
  const [data, setData] = useState(null);
  const [holds, setHolds] = useState([]);
  const [payouts, setPayouts] = useState([]);
  const [partners, setPartners] = useState([]);
  const [versions, setVersions] = useState([]);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [me, setMe] = useState(null);
  const [form, setForm] = useState({ partner_id: '', month: '2026-11' });
  const [holdForm, setHoldForm] = useState({ kind: 'TAX_FORM', processor: 'Alpha', month: '2026-11', reason: 'W-9 not received' });

  async function load() {
    try {
      const d = await api('/api/deposits');
      setData(d);
      setHolds((await api('/api/deposits/holds')).holds);
      setPayouts((await api('/api/payouts')).payouts);
      setVersions((await api('/api/pay-orders')).versions);
      setError(null);
    } catch (err) { setError(err.message); }
  }
  useEffect(() => {
    api('/api/auth/me').then((d) => setMe(d.user)).catch(() => {});
    api('/api/partners').then((d) => setPartners(d.partners)).catch(() => {});
    load();
  }, []);

  async function apply(id) {
    setError(null); setMsg('');
    try {
      const r = await api(`/api/deposits/${id}/apply`, { body: {} });
      setMsg(`Applied. Gap before ${usd(r.gap_before ?? r.gap_cents)} → after ${usd(r.gap_after ?? r.gap_cents)}. ${r.hold_action || ''}`);
      load();
    } catch (err) { setError(err.message); }
  }

  async function verify(id) {
    setError(null); setMsg('');
    try {
      await api(`/api/deposits/holds/${id}/verify`, { body: {} });
      setMsg('Document hold verified by the owner.');
      load();
    } catch (err) { setError(err.message); }
  }

  async function placeHold() {
    setError(null); setMsg('');
    try {
      await api('/api/deposits/holds', { body: holdForm });
      setMsg(`${holdForm.kind} hold placed for ${holdForm.processor} ${holdForm.month}.`);
      load();
    } catch (err) { setError(err.message); }
  }

  async function release() {
    if (busy) return;
    setBusy(true); setError(null); setMsg('');
    try {
      const r = await api('/api/payouts', { body: { partner_id: form.partner_id, month: form.month } });
      setMsg(r.already_released ? 'Already released earlier: the same payout came back, no duplicate.' : `Simulated payout released: ${usd(r.payout.amount_cents)}.`);
      await load();
    } catch (err) { setError(err.message); }
    finally { setBusy(false); }
  }

  const canApply = me && (me.role === 'OWNER' || me.role === 'EDITOR');
  const isOwner = me?.role === 'OWNER';

  return (
    <Page title="Deposits, holds & payout" sub="Deposits are matched to the month's residual. A shortfall or a missing document holds the payout until it is cleared.">
      <Err error={error} />
      {msg ? <div className="notice ok">{msg}</div> : null}

      <div className="card">
        <h2>Reconciliation by processor and month</h2>
        {!data ? <TableSkeleton /> : data.reconciliations.length === 0 ? <Empty>No residual lines to reconcile yet.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Processor</th><th>Month</th><th className="num">Expected</th><th className="num">Applied</th><th className="num">Gap</th><th>Holds</th></tr></thead>
            <tbody>
              {data.reconciliations.map((r) => (
                <tr key={`${r.processor}-${r.month}`}>
                  <td>{r.processor}</td><td>{r.month}</td>
                  <td className="num"><Money cents={r.expected_cents} /></td>
                  <td className="num"><Money cents={r.applied_cents} /></td>
                  <td className="num"><Money cents={r.gap_cents} /></td>
                  <td className="small">
                    {r.holds.length === 0 ? <span className="muted">none</span> : r.holds.map((h) => (
                      <span key={h.id} className="badge warn" style={{ marginRight: 4 }}>{h.kind} {h.status}</span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>

      <div className="card">
        <h2>Deposits received</h2>
        {!data ? <TableSkeleton /> : data.deposits.length === 0 ? <Empty>No deposits imported.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Processor</th><th>Month</th><th>Reference</th><th className="num">Amount</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {data.deposits.map((d) => (
                <tr key={d.id}>
                  <td>{d.processor}</td><td>{d.month}</td><td className="mono">{d.reference}</td>
                  <td className="num"><Money cents={d.amount_cents} /></td>
                  <td><Badge value={d.status} /></td>
                  <td>{d.status === 'unapplied' && canApply ? <button className="small primary" onClick={() => apply(d.id)}>Apply</button> : <span className="tag">{stamp(d.applied_at)}</span>}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
        <p className="small muted" style={{ marginTop: 8 }}>Applying a deposit twice is safe: the second call reports the same numbers and changes nothing.</p>
      </div>

      <div className="grid cols-2">
        <div className="card">
          <h2>Holds</h2>
          <div className="spread" style={{ marginBottom: 8 }}>
            <span className="small muted">Shortfalls clear from the reconciliation. A document hold needs the owner.</span>
          </div>
          {isOwner ? (
            <div className="row" style={{ marginBottom: 12 }}>
              <div style={{ flex: '0 0 150px' }}>
                <label>Kind</label>
                <select value={holdForm.kind} onChange={(e) => setHoldForm({ ...holdForm, kind: e.target.value })}>
                  <option value="TAX_FORM">Tax form (W-9/W-8BEN)</option>
                  <option value="BANK_EVIDENCE">Bank evidence</option>
                  <option value="STATEMENT">Statement</option>
                  <option value="OTHER_DOCUMENT">Other document</option>
                </select>
              </div>
              <div style={{ flex: '0 0 110px' }}>
                <label>Month</label>
                <input value={holdForm.month} onChange={(e) => setHoldForm({ ...holdForm, month: e.target.value })} />
              </div>
              <div><label>Reason</label><input value={holdForm.reason} onChange={(e) => setHoldForm({ ...holdForm, reason: e.target.value })} /></div>
              <div className="tight"><button className="small" onClick={placeHold}>Place hold</button></div>
            </div>
          ) : null}
          {holds.length === 0 ? <Empty>No holds recorded.</Empty> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Kind</th><th>Month</th><th className="num">Amount</th><th>Status</th><th></th></tr></thead>
              <tbody>
                {holds.map((h) => (
                  <tr key={h.id}>
                    <td>{h.kind}</td><td>{h.month || '-'}</td>
                    <td className="num"><Money cents={h.amount_cents} /></td>
                    <td><Badge value={h.status} /></td>
                    <td>{h.status === 'open' && h.kind !== 'SHORTFALL' && isOwner ? <button className="small primary" onClick={() => verify(h.id)}>Verify</button> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
        </div>

        <div className="card">
          <h2>Simulated payout</h2>
          <div className="row">
            <div>
              <label>Partner</label>
              <select value={form.partner_id} onChange={(e) => setForm({ ...form, partner_id: e.target.value })}>
                <option value="">Choose...</option>
                {partners.filter((p) => p.kind !== 'HOUSE').map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
            <div style={{ flex: '0 0 130px' }}>
              <label>Month</label>
              <input value={form.month} onChange={(e) => setForm({ ...form, month: e.target.value })} />
            </div>
            <div className="tight"><button className="primary" onClick={release} disabled={!isOwner || !form.partner_id || busy} aria-busy={busy || undefined}>
              {busy ? <Spinner /> : null}{busy ? 'Releasing...' : 'Release'}
            </button></div>
          </div>
          <p className="small muted" style={{ marginTop: 8 }}>
            One release per partner and month. Published pay orders: {versions.filter((v) => v.status === 'published').length}.
          </p>
          <h3>Released</h3>
          {payouts.length === 0 ? <Empty>Nothing released yet.</Empty> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Partner</th><th>Month</th><th className="num">Amount</th><th>When</th></tr></thead>
              <tbody>
                {payouts.map((p) => (
                  <tr key={p.id}>
                    <td>{p.partner_name}</td><td>{p.month}</td>
                    <td className="num"><Money cents={p.amount_cents} /></td>
                    <td className="small">{stamp(p.released_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
        </div>
      </div>
    </Page>
  );
}
