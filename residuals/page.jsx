'use client';

import { useEffect, useState } from 'react';
import { api, usd, pct, stamp } from '../../lib/api';
import { Page, Err, Empty, Badge, Money, TableSkeleton, useIncremental, ShowMore } from '../ui';

/** Older rows stored the column name as a prefix; show only what the processor actually wrote. */
function cleanReason(reason) {
  return String(reason || '').replace(/^[a-z_]*(kind|reason|type|code|description|memo|adjustment_reason|note):\s*/i, '').trim();
}

export default function ResidualsPage() {
  const [month, setMonth] = useState('2026-11');
  const [data, setData] = useState(null);
  const rows = useIncremental(data ? data.lines : null, 25);
  const [summary, setSummary] = useState(null);
  const [corrections, setCorrections] = useState([]);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState('');
  const [me, setMe] = useState(null);

  async function load(m = month) {
    try {
      setData(await api(`/api/residuals?month=${encodeURIComponent(m)}`));
      setSummary(await api(`/api/residuals/summary?month=${encodeURIComponent(m)}`));
      setCorrections((await api('/api/corrections')).corrections);
      setError(null);
    } catch (err) { setError(err.message); }
  }

  useEffect(() => { api('/api/auth/me').then((d) => setMe(d.user)).catch(() => {}); load(month); }, []);

  async function decide(id, action) {
    setMsg(''); setError(null);
    try {
      await api(`/api/corrections/${id}/${action}`, { body: {} });
      setMsg(action === 'approve' ? 'Approved. A linked adjustment was posted; the original row is untouched.' : 'Rejected.');
      load(month);
    } catch (err) { setError(err.message); }
  }

  const isOwner = me?.role === 'OWNER';

  return (
    <Page title="Residual lines" sub="Original rows are never edited. An approved correction posts a linked adjustment next to them.">
      <div className="card">
        <form className="row" onSubmit={(e) => { e.preventDefault(); load(month); }}>
          <div style={{ flex: '0 0 180px' }}>
            <label>Month</label>
            <input value={month} onChange={(e) => setMonth(e.target.value)} placeholder="2026-11" />
          </div>
          <div className="tight"><button className="primary">Load</button></div>
        </form>
      </div>

      <Err error={error} />
      {msg ? <div className="notice ok">{msg}</div> : null}

      {summary ? (
        <div className="grid cols-3">
          {summary.by_processor.map((r) => (
            <div className="stat" key={`${r.month}-${r.processor}`}>
              <div className="label">{r.processor} · {r.month}</div>
              <div className="value">{usd(r.total_cents)}</div>
              <div className="hint">{r.lines} line(s)</div>
            </div>
          ))}
        </div>
      ) : null}

      <div className="card" style={{ marginTop: 16 }}>
        <h2>Lines</h2>
        {!data ? <TableSkeleton /> : data.lines.length === 0 ? <Empty>No lines for this month in your scope.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Processor</th><th>MID</th><th>Line</th><th>Kind</th><th>Reason</th><th className="num">Net</th><th>Partner</th><th className="num">Split</th></tr></thead>
            <tbody>
              {rows.visible.map((l) => (
                <tr key={l.id}>
                  <td>{l.processor}</td><td className="mono">{l.mid}</td>
                  <td className="mono">{l.source_line_id}</td>
                  <td><Badge value={l.kind} /></td>
                  <td className="small">{cleanReason(l.reason) || ''}</td>
                  <td className="num"><Money cents={l.net_cents} /></td>
                  <td>{l.partner_name || '-'}</td>
                  <td className="num">{l.split_pct ? pct(l.split_pct) : ''}</td>
                </tr>
              ))}
              <tr><th colSpan={4}>Total</th><th className="num">{usd(data.total_cents)}</th><th colSpan={2}></th></tr>
            </tbody>
          </table></div>
        )}
          <ShowMore remaining={rows.remaining} shown={rows.shown} total={rows.total} onClick={rows.showMore} />
      </div>

      <div className="card">
        <h2>Corrections waiting for approval</h2>
        {corrections.length === 0 ? <Empty>No corrections recorded.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Requested</th><th>Line</th><th className="num">Was</th><th className="num">Becomes</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {corrections.map((c) => (
                <tr key={c.id}>
                  <td>{stamp(c.requested_at)}</td>
                  <td className="mono">{c.processor}/{c.mid} · {c.source_line_id}</td>
                  <td className="num">{usd(c.old_cents)}</td>
                  <td className="num">{usd(c.new_cents)}</td>
                  <td><Badge value={c.status} /></td>
                  <td>
                    {c.status === 'pending' && isOwner ? (
                      <>
                        <button className="small primary" onClick={() => decide(c.id, 'approve')}>Approve</button>{' '}
                        <button className="small danger" onClick={() => decide(c.id, 'reject')}>Reject</button>
                      </>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>
    </Page>
  );
}
