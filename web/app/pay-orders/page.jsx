'use client';

import { useEffect, useState } from 'react';
import { api, usd, pct } from '../../lib/api';
import { Page, Err, Empty, Badge, Money, TableSkeleton, Spinner } from '../ui';

/** Older rows stored the column name as a prefix; show only what the processor actually wrote. */
function cleanReason(reason) {
  return String(reason || '').replace(/^[a-z_]*(kind|reason|type|code|description|memo|adjustment_reason|note):\s*/i, '').trim();
}

export default function PayOrdersPage() {
  const [month, setMonth] = useState('2026-11');
  const [versions, setVersions] = useState(null);
  const [detail, setDetail] = useState(null);
  const [partners, setPartners] = useState([]);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState('');
  const [me, setMe] = useState(null);
  const [calc, setCalc] = useState({ gross: '1000.00', tier1: '40', tier2: '25' });
  const [calcOut, setCalcOut] = useState(null);
  const [confirming, setConfirming] = useState(null);

  async function load() {
    setConfirming(null);
    try { setVersions((await api(`/api/pay-orders?month=${encodeURIComponent(month)}`)).versions); } catch (err) { setError(err.message); }
  }
  useEffect(() => {
    api('/api/auth/me').then((d) => setMe(d.user)).catch(() => {});
    api('/api/partners').then((d) => setPartners(d.partners)).catch(() => {});
    load();
  }, []);

  async function build() {
    if (busy) return;
    setBusy('build'); setError(null); setMsg('');
    try {
      const r = await api('/api/pay-orders', { body: { month } });
      setMsg(`Draft version ${r.version.version} built from posted lines only.`);
      await load();
    } catch (err) { setError(err.message); }
    finally { setBusy(''); }
  }

  async function publish(id) {
    if (busy) return;
    setBusy(`publish:${id}`); setError(null); setMsg('');
    try {
      await api(`/api/pay-orders/${id}/publish`, { body: {} });
      setMsg('Published. The previous version was superseded and kept.');
      setConfirming(null);
      await load();
    } catch (err) { setError(err.message); }
    finally { setBusy(''); }
  }

  async function openVersion(id) {
    try { setDetail(await api(`/api/pay-orders/${id}`)); } catch (err) { setError(err.message); }
  }

  async function preview() {
    setError(null);
    try {
      const cents = Math.round(Number(calc.gross) * 100);
      const out = await api('/api/pay-orders/preview', {
        body: {
          gross_cents: cents,
          tiers: [
            { partner_id: partners[0]?.id || 'a', basis: 'GROSS', pct: Number(calc.tier1) },
            { partner_id: partners[1]?.id || 'b', basis: 'BALANCE', pct: Number(calc.tier2) },
          ],
        },
      });
      setCalcOut(out);
    } catch (err) { setError(err.message); }
  }

  const isOwner = me?.role === 'OWNER';

  return (
    <Page title="Pay orders" sub="Commission orders are versioned. Publishing a new version supersedes the old one and keeps its effective window.">
      <Err error={error} />
      {msg ? <div className="notice ok">{msg}</div> : null}

      <div className="card">
        <div className="row">
          <div style={{ flex: '0 0 180px' }}>
            <label>Month</label>
            <input value={month} onChange={(e) => setMonth(e.target.value)} />
          </div>
          <div className="tight"><button onClick={load}>Load</button></div>
          {isOwner ? (
            <div className="tight">
              <button className="primary" onClick={build} disabled={Boolean(busy)} aria-busy={busy === 'build' || undefined}>
                {busy === 'build' ? <Spinner /> : null}{busy === 'build' ? 'Building...' : 'Build draft from posted lines'}
              </button>
            </div>
          ) : null}
        </div>
        <p className="small muted" style={{ marginTop: 8 }}>
          Only posted lines go in. Held amounts sit in the exception queue and are never spread across partners.
        </p>
      </div>

      <div className="card">
        <h2>Versions for {month}</h2>
        {confirming ? (
          <div className="notice warn" role="alertdialog" aria-label={`Confirm publishing version ${confirming.version}`}>
            <strong>Publish v{confirming.version} for {month}?</strong>
            <div className="small" style={{ marginTop: 4 }}>
              {usd(confirming.partner_total_cents)} to partners and {usd(confirming.house_total_cents)} to the house,
              effective {new Date().toISOString().slice(0, 10)}.
              {versions?.some((v) => v.status === 'published')
                ? ' The version published now is superseded and kept.'
                : ' Nothing is published for this month yet.'}
            </div>
            <div className="row" style={{ marginTop: 8, gap: 8 }}>
              <div className="tight">
                <button className="primary" onClick={() => publish(confirming.id)} disabled={Boolean(busy)}>
                  {busy === `publish:${confirming.id}` ? <Spinner /> : null}Yes, publish v{confirming.version}
                </button>
              </div>
              <div className="tight"><button onClick={() => setConfirming(null)} disabled={Boolean(busy)}>Cancel</button></div>
            </div>
          </div>
        ) : null}
        {!versions ? <TableSkeleton /> : versions.length === 0 ? <Empty>No pay order for {month} yet. Build a draft from the posted lines above; nothing is published until you say so.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Version</th><th>Status</th><th className="num">Basis</th><th className="num">Partners</th><th className="num">House</th><th>Effective</th><th></th></tr></thead>
            <tbody>
              {versions.map((v) => (
                <tr key={v.id}>
                  <td>v{v.version}</td>
                  <td><Badge value={v.status} /></td>
                  <td className="num"><Money cents={v.basis_total_cents} /></td>
                  <td className="num"><Money cents={v.partner_total_cents} /></td>
                  <td className="num"><Money cents={v.house_total_cents} /></td>
                  <td className="small">{v.effective_from || '-'} → {v.effective_to || 'now'}</td>
                  <td>
                    <button className="small" onClick={() => openVersion(v.id)}>Lines</button>{' '}
                    {isOwner && v.status === 'draft' ? <button className="small primary" onClick={() => setConfirming(v)}>Publish</button> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>

      {detail ? (
        <div className="card">
          <div className="spread">
            <h2>Version {detail.version} · {detail.status}</h2>
            <button className="small" onClick={() => setDetail(null)}>Close</button>
          </div>
          <h3>Terms</h3>
          <div className="table-wrap"><table>
            <thead><tr><th>Tier</th><th>Partner</th><th>Basis</th><th className="num">Share</th></tr></thead>
            <tbody>
              {detail.terms.map((t) => (
                <tr key={`${t.seq}-${t.partner_id}`}>
                  <td>{t.seq}</td><td>{t.partner_name}</td><td>{t.basis}</td><td className="num">{pct(t.pct)}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
          <h3>Lines</h3>
          <div className="table-wrap"><table>
            <thead><tr><th>Processor</th><th>MID</th><th>Line</th><th>Kind</th><th>Reason</th><th className="num">Gross</th><th className="num">Partner</th><th className="num">House</th></tr></thead>
            <tbody>
              {detail.lines.map((l) => (
                <tr key={l.id}>
                  <td>{l.processor}</td><td className="mono">{l.mid}</td>
                  <td className="mono">{l.source_line_id}</td>
                  <td>{l.kind === 'adjustment' ? 'Adjustment' : 'Original'}</td>
                  <td className="muted">{cleanReason(l.reason) || '-'}</td>
                  <td className="num"><Money cents={l.gross_cents} /></td>
                  <td className="num"><Money cents={l.partner_cents} /></td>
                  <td className="num"><Money cents={l.house_cents} /></td>
                </tr>
              ))}
              <tr>
                <th colSpan={5}>Totals</th>
                <th className="num">{usd(detail.basis_total_cents)}</th>
                <th className="num">{usd(detail.partner_total_cents)}</th>
                <th className="num">{usd(detail.house_total_cents)}</th>
              </tr>
            </tbody>
          </table></div>
        </div>
      ) : null}

      <div className="card">
        <h2>Split calculator (the 40% then 25% of balance example)</h2>
        <div className="row">
          <div><label>Gross USD</label><input value={calc.gross} onChange={(e) => setCalc({ ...calc, gross: e.target.value })} /></div>
          <div><label>Tier 1 · % of gross</label><input value={calc.tier1} onChange={(e) => setCalc({ ...calc, tier1: e.target.value })} /></div>
          <div><label>Tier 2 · % of balance</label><input value={calc.tier2} onChange={(e) => setCalc({ ...calc, tier2: e.target.value })} /></div>
          <div className="tight"><button onClick={preview}>Calculate</button></div>
        </div>
        {calcOut ? (
          <div className="table-wrap"><table style={{ marginTop: 12 }}>
            <thead><tr><th>Tier</th><th>Basis</th><th className="num">Share</th><th className="num">Amount</th></tr></thead>
            <tbody>
              {calcOut.allocations.map((a) => (
                <tr key={a.seq}><td>{a.seq}</td><td>{a.basis}</td><td className="num">{pct(a.pct)}</td><td className="num"><Money cents={a.cents} /></td></tr>
              ))}
              <tr><th colSpan={3}>House</th><th className="num">{usd(calcOut.house_cents)}</th></tr>
            </tbody>
          </table></div>
        ) : <Empty>Run the calculator to see the tiers split a gross amount.</Empty>}
      </div>
    </Page>
  );
}
