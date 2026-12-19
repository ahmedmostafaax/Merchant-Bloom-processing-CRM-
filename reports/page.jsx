'use client';

import { useEffect, useState } from 'react';
import { api, usd, stamp } from '../../lib/api';
import { Page, Err, Empty, Stat, TableSkeleton } from '../ui';

export default function ReportsPage() {
  const [data, setData] = useState(null);
  const [month, setMonth] = useState('2026-11');
  const [volume, setVolume] = useState(null);
  const [source, setSource] = useState(null);
  const [error, setError] = useState(null);

  async function load() {
    try {
      setData(await api('/api/reports/dashboard'));
      setError(null);
    } catch (err) { setError(err.message); }
  }
  useEffect(() => { load(); }, []);

  async function drill(groupBy) {
    setError(null);
    try {
      setVolume(await api(`/api/reports/volume?month=${month}&group_by=${groupBy}`));
      setSource(null);
    } catch (err) { setError(err.message); }
  }

  async function openSource(row) {
    setError(null);
    try {
      setSource(await api(`/api/reports/volume/source?month=${row.month}&processor=${row.processor}${row.mid ? `&mid=${row.mid}` : ''}`));
    } catch (err) { setError(err.message); }
  }

  return (
    <Page
      title="Owner dashboard"
      sub={data ? `Volume, funds due vs received, partner balances, missing statements, cases and deadlines. Refreshed ${stamp(data.refreshed_at)}.` : 'Loading...'}
      actions={<a className="btn" href="/api/reports/cpa-export?year=2026">CPA export (no tax IDs)</a>}
    >
      <Err error={error} />
      {!data ? <TableSkeleton /> : (
        <>
          <div className="grid cols-4">
            <Stat label="Earned" value={usd(data.balances.earned_cents)} hint="partner share, published orders" />
            <Stat
              label="Held in open exceptions"
              value={usd(data.balances.held_cents)}
              hint={`${data.balances.held_count} open record(s); ${data.balances.held_reversal_count} reversal(s) of ${usd(data.balances.held_reversal_cents)} counted separately`}
            />
            <Stat label="Approved" value={usd(data.balances.approved_cents)} hint="published and payable" />
            <Stat label="Paid" value={usd(data.balances.paid_cents)} hint="simulated releases" />
          </div>

          <div className="grid cols-2" style={{ marginTop: 16 }}>
            <div className="card">
              <h2>Funds due vs received</h2>
              <div className="table-wrap"><table>
                <thead><tr><th>Processor</th><th>Month</th><th className="num">Due</th><th className="num">Received</th><th className="num">Gap</th></tr></thead>
                <tbody>
                  {data.funds.map((f) => (
                    <tr key={`${f.processor}-${f.month}`}>
                      <td>{f.processor}</td><td>{f.month}</td>
                      <td className="num">{usd(f.due_cents)}</td>
                      <td className="num">{usd(f.received_cents)}</td>
                      <td className="num">{usd(Number(f.due_cents) - Number(f.received_cents))}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            </div>

            <div className="card">
              <h2>Cases and deadlines</h2>
              <div className="table-wrap"><table><tbody>
                <tr><th>Open cases</th><td className="num">{data.cases.open_cases}</td></tr>
                <tr><th>Waiting on review</th><td className="num">{data.cases.needs_review}</td></tr>
                <tr><th>Past the response target</th><td className="num">{data.cases.overdue}</td></tr>
                <tr><th>Open disputes</th><td className="num">{data.disputes.open_disputes}</td></tr>
                <tr><th>Disputes past deadline</th><td className="num">{data.disputes.overdue}</td></tr>
                <tr><th>Disputed amount at risk</th><td className="num">{usd(data.disputes.at_risk_cents)}</td></tr>
              </tbody></table></div>
              <h3>Missing statements</h3>
              {data.missing_statements.length === 0 ? <Empty>Every active processor has a statement for last month.</Empty> : (
                <div className="table-wrap"><table><tbody>
                  {data.missing_statements.map((m) => <tr key={m.processor}><td>{m.processor}</td><td className="num">{m.accounts} account(s)</td></tr>)}
                </tbody></table></div>
              )}
            </div>
          </div>

          <div className="card">
            <div className="spread">
              <h2 style={{ margin: 0 }}>Volume drill-down</h2>
              <div className="row" style={{ flex: '0 0 auto' }}>
                <div style={{ flex: '0 0 120px' }}><input value={month} onChange={(e) => setMonth(e.target.value)} /></div>
                <div className="tight"><button onClick={() => drill('processor')}>By processor</button></div>
                <div className="tight"><button onClick={() => drill('location')}>By location</button></div>
              </div>
            </div>
            {!volume ? <Empty>Pick a grouping to drill in.</Empty> : (
              <div className="table-wrap"><table>
                <thead>
                  <tr>
                    {volume.group_by === 'location' ? <><th>Business</th><th>Location</th></> : <th>Processor</th>}
                    <th>MID</th><th>Month</th><th className="num">Lines</th><th className="num">Volume</th><th></th>
                  </tr>
                </thead>
                <tbody>
                  {volume.rows.map((r, i) => (
                    <tr key={i}>
                      {volume.group_by === 'location' ? <><td>{r.business}</td><td>{r.location || '-'}</td></> : <td>{r.processor}</td>}
                      <td className="mono">{r.mid || ''}</td>
                      <td>{r.month}</td>
                      <td className="num">{r.lines}</td>
                      <td className="num">{usd(r.total_cents)}</td>
                      <td><button className="small" onClick={() => openSource(r)}>Source rows</button></td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            )}
            {source ? (
              <div className="table-wrap"><table style={{ marginTop: 12 }}>
                <thead><tr><th>Line</th><th>Processor</th><th>MID</th><th>Kind</th><th className="num">Net</th></tr></thead>
                <tbody>
                  {source.rows.map((s) => (
                    <tr key={s.id}>
                      <td className="mono">{s.source_line_id}</td><td>{s.processor}</td><td className="mono">{s.mid}</td>
                      <td>{s.kind}</td><td className="num">{usd(s.net_cents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            ) : null}
          </div>
        </>
      )}
    </Page>
  );
}
