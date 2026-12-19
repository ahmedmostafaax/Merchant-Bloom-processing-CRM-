'use client';

import { useEffect, useState } from 'react';
import { api, usd, stamp } from '../../lib/api';
import { Page, Err, Ok, Empty, Stat, Badge, TableSkeleton } from '../ui';

const cents = (v) => Math.round(Number(v || 0) * 100);

export default function AuditsPage() {
  const [reviews, setReviews] = useState(null);
  const [audits, setAudits] = useState(null);
  const [incidents, setIncidents] = useState(null);
  const [drafts, setDrafts] = useState(null);
  const [cases, setCases] = useState([]);
  const [error, setError] = useState(null);
  const [ok, setOk] = useState(null);

  const [review, setReview] = useState({ processor: 'Alpha', month: '2026-11', volume: '100000.00', txn_count: 2000, quoted_bps: 20, quoted_per_txn_cents: 5, actual: '340.00' });
  const [audit, setAudit] = useState({ processor: 'Alpha', month: '2026-11', item: 'per-transaction fee', agreed: 3, charged: 5, units: 10000, affected: 80 });
  const [feed, setFeed] = useState({ processor: 'Alpha', month: '2026-11' });
  const [feedResult, setFeedResult] = useState(null);
  const [draft, setDraft] = useState({ support_case_id: '', kind: 'support_reply' });
  const [recovery, setRecovery] = useState({ id: null, amount: '', realised: true, note: '' });

  async function load() {
    try {
      const [r, a, i, d] = await Promise.all([
        api('/api/audits/statement-reviews'),
        api('/api/audits/schedule-audits'),
        api('/api/audits/feed-incidents'),
        api('/api/audits/reply-drafts'),
      ]);
      setReviews(r); setAudits(a); setIncidents(i); setDrafts(d);
      setError(null);
    } catch (err) { setError(err.message); }
  }
  useEffect(() => {
    load();
    api('/api/support/cases').then((d) => setCases(d.cases)).catch(() => {});
  }, []);

  async function run(fn) {
    setError(null); setOk(null);
    try { await fn(); await load(); } catch (err) { setError(err.message); }
  }

  return (
    <Page
      title="Audits and automation"
      sub="Check what a processor charged against what was quoted, recover the difference, tell a feed failure apart from merchants leaving, and prepare replies for a person to send."
    >
      <Err error={error} />
      <Ok message={ok} />

      <div className="grid cols-4">
        <Stat label="Statements flagged" value={reviews ? reviews.summary.flagged : '-'} hint={reviews ? `${usd(reviews.summary.potential_savings_cents)} above quote` : ''} />
        <Stat label="Audit money open" value={audits ? usd(audits.summary.open_cents) : '-'} hint={audits ? `${usd(audits.summary.realised_income_cents)} realised` : ''} />
        <Stat label="Open feed incidents" value={incidents ? incidents.summary.open : '-'} hint={incidents ? `${incidents.summary.accounts_affected} accounts affected` : ''} />
        <Stat label="Drafts waiting" value={drafts ? drafts.drafts.filter((d) => d.status === 'draft').length : '-'} hint="nothing is sent from here" />
      </div>

      <div className="card">
        <h2>Statement review: was the charge inside the quote?</h2>
        <div className="row">
          <div style={{ flex: '0 0 110px' }}><label>Processor</label><input value={review.processor} onChange={(e) => setReview({ ...review, processor: e.target.value })} /></div>
          <div style={{ flex: '0 0 100px' }}><label>Month</label><input value={review.month} onChange={(e) => setReview({ ...review, month: e.target.value })} /></div>
          <div style={{ flex: '0 0 120px' }}><label>Volume</label><input value={review.volume} onChange={(e) => setReview({ ...review, volume: e.target.value })} /></div>
          <div style={{ flex: '0 0 100px' }}><label>Transactions</label><input value={review.txn_count} onChange={(e) => setReview({ ...review, txn_count: e.target.value })} /></div>
          <div style={{ flex: '0 0 90px' }}><label>Quoted bps</label><input value={review.quoted_bps} onChange={(e) => setReview({ ...review, quoted_bps: e.target.value })} /></div>
          <div style={{ flex: '0 0 100px' }}><label>Per txn (c)</label><input value={review.quoted_per_txn_cents} onChange={(e) => setReview({ ...review, quoted_per_txn_cents: e.target.value })} /></div>
          <div style={{ flex: '0 0 120px' }}><label>Charged</label><input value={review.actual} onChange={(e) => setReview({ ...review, actual: e.target.value })} /></div>
          <div className="tight"><button onClick={() => run(async () => {
            await api('/api/audits/statement-reviews', {
              body: {
                processor: review.processor, month: review.month, volume_usd: review.volume,
                txn_count: Number(review.txn_count), quoted_bps: Number(review.quoted_bps),
                quoted_per_txn_cents: Number(review.quoted_per_txn_cents), actual_markup_usd: review.actual,
              },
            });
            setOk('Statement checked.');
          })}>Check statement</button></div>
        </div>
        {!reviews ? <TableSkeleton /> : reviews.reviews.length === 0 ? <Empty>No statements checked yet.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Month</th><th>Processor</th><th className="num">Expected</th><th className="num">Charged</th><th className="num">Variance</th><th>Status</th></tr></thead>
            <tbody>
              {reviews.reviews.map((r) => (
                <tr key={r.id}>
                  <td>{r.month}</td><td>{r.processor}</td>
                  <td className="num">{usd(r.expected_markup_cents)}</td>
                  <td className="num">{usd(r.actual_markup_cents)}</td>
                  <td className="num">{usd(r.variance_cents)}</td>
                  <td><Badge value={r.status === 'flagged' ? 'above quote' : 'inside quote'} /></td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>

      <div className="card">
        <h2>Schedule audit: what the rate difference cost</h2>
        <div className="row">
          <div style={{ flex: '0 0 110px' }}><label>Processor</label><input value={audit.processor} onChange={(e) => setAudit({ ...audit, processor: e.target.value })} /></div>
          <div style={{ flex: '0 0 100px' }}><label>Month</label><input value={audit.month} onChange={(e) => setAudit({ ...audit, month: e.target.value })} /></div>
          <div style={{ flex: '1 1 160px' }}><label>Item</label><input value={audit.item} onChange={(e) => setAudit({ ...audit, item: e.target.value })} /></div>
          <div style={{ flex: '0 0 110px' }}><label>Agreed (c)</label><input value={audit.agreed} onChange={(e) => setAudit({ ...audit, agreed: e.target.value })} /></div>
          <div style={{ flex: '0 0 110px' }}><label>Charged (c)</label><input value={audit.charged} onChange={(e) => setAudit({ ...audit, charged: e.target.value })} /></div>
          <div style={{ flex: '0 0 100px' }}><label>Base units</label><input value={audit.units} onChange={(e) => setAudit({ ...audit, units: e.target.value })} /></div>
          <div style={{ flex: '0 0 90px' }}><label>Affected %</label><input value={audit.affected} onChange={(e) => setAudit({ ...audit, affected: e.target.value })} /></div>
          <div className="tight"><button onClick={() => run(async () => {
            await api('/api/audits/schedule-audits', {
              body: {
                processor: audit.processor, month: audit.month, item: audit.item,
                agreed_rate_cents: Number(audit.agreed), charged_rate_cents: Number(audit.charged),
                base_units: Number(audit.units), affected_pct: Number(audit.affected),
              },
            });
            setOk('Schedule audited.');
          })}>Audit</button></div>
        </div>

        {!audits ? <TableSkeleton /> : audits.audits.length === 0 ? <Empty>Nothing audited yet.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Month</th><th>Processor</th><th>Item</th><th className="num">Difference</th><th className="num">Flagged</th><th className="num">Recovered</th><th className="num">Open</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {audits.audits.map((a) => (
                <tr key={a.id}>
                  <td>{a.month}</td><td>{a.processor}</td><td>{a.item}</td>
                  <td className="num">{usd(a.difference_cents)}</td>
                  <td className="num">{usd(a.flagged_cents)}</td>
                  <td className="num">{usd(a.recovered_cents)}</td>
                  <td className="num">{usd(a.open_cents)}</td>
                  <td><Badge value={a.status === 'recovered' ? 'recovered' : a.status.replace('_', ' ')} /></td>
                  <td>{Number(a.open_cents) > 0 ? <button className="small" onClick={() => setRecovery({ id: a.id, amount: '', realised: true, note: '' })}>Record recovery</button> : null}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}

        {recovery.id ? (
          <div className="row" style={{ marginTop: 10 }}>
            <div style={{ flex: '0 0 130px' }}><label>Amount</label><input value={recovery.amount} onChange={(e) => setRecovery({ ...recovery, amount: e.target.value })} placeholder="100.00" /></div>
            <div style={{ flex: '0 0 170px' }}><label>Realised</label>
              <select value={recovery.realised ? 'yes' : 'no'} onChange={(e) => setRecovery({ ...recovery, realised: e.target.value === 'yes' })}>
                <option value="yes">Credit received</option>
                <option value="no">Disputed, not received</option>
              </select>
            </div>
            <div style={{ flex: '1 1 200px' }}><label>Note</label><input value={recovery.note} onChange={(e) => setRecovery({ ...recovery, note: e.target.value })} /></div>
            <div className="tight"><button onClick={() => run(async () => {
              await api(`/api/audits/schedule-audits/${recovery.id}/recoveries`, {
                body: { amount_cents: cents(recovery.amount), realised: recovery.realised, note: recovery.note },
              });
              setRecovery({ id: null, amount: '', realised: true, note: '' });
              setOk('Recovery recorded. Only realised money counts as income.');
            })}>Save</button></div>
            <div className="tight"><button className="small" onClick={() => setRecovery({ id: null, amount: '', realised: true, note: '' })}>Cancel</button></div>
          </div>
        ) : null}
      </div>

      <div className="card">
        <h2>Feed check: are merchants leaving, or did the feed stop?</h2>
        <div className="row">
          <div style={{ flex: '0 0 140px' }}><label>Processor</label><input value={feed.processor} onChange={(e) => setFeed({ ...feed, processor: e.target.value })} /></div>
          <div style={{ flex: '0 0 110px' }}><label>Month</label><input value={feed.month} onChange={(e) => setFeed({ ...feed, month: e.target.value })} /></div>
          <div className="tight"><button onClick={async () => {
            setError(null); setFeedResult(null);
            try { setFeedResult(await api('/api/audits/feed-check', { body: feed })); await load(); } catch (err) { setError(err.message); }
          }}>Run check</button></div>
        </div>
        {feedResult ? (
          <div className={`notice ${feedResult.classification === 'incident' ? 'err' : 'ok'}`}>
            {feedResult.message}
            {feedResult.classification === 'attrition' ? ` Quiet accounts: ${feedResult.quiet_accounts.map((q) => q.mid).join(', ')}.` : ''}
          </div>
        ) : null}
        {!incidents ? <TableSkeleton /> : incidents.incidents.length === 0 ? <Empty>No incidents recorded.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>First quiet month</th><th>Processor</th><th className="num">Accounts</th><th>Status</th><th>MIDs</th><th></th></tr></thead>
            <tbody>
              {incidents.incidents.map((i) => (
                <tr key={i.id}>
                  <td>{i.first_quiet_month}</td><td>{i.processor}</td>
                  <td className="num">{i.account_count}</td>
                  <td><Badge value={i.status} /></td>
                  <td className="mono small">{i.accounts.map((a) => a.mid).join(', ')}</td>
                  <td>{i.status === 'open' ? <button className="small" onClick={() => run(async () => {
                    await api(`/api/audits/feed-incidents/${i.id}/resolve`, { body: { note: 'Resolved from the audits screen' } });
                    setOk('Incident closed.');
                  })}>Resolve</button> : null}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>

      <div className="card">
        <h2>Reply drafts (a person sends these, not the CRM)</h2>
        <div className="row">
          <div style={{ flex: '1 1 320px' }}><label>Support case</label>
            <select value={draft.support_case_id} onChange={(e) => setDraft({ ...draft, support_case_id: e.target.value })}>
              <option value="">Pick a case</option>
              {cases.map((c) => <option key={c.id} value={c.id}>{c.subject}{c.business_name ? ` - ${c.business_name}` : ''}</option>)}
            </select>
          </div>
          <div style={{ flex: '0 0 180px' }}><label>Kind</label>
            <select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}>
              <option value="support_reply">Support reply</option>
              <option value="reminder">Reminder</option>
              <option value="statement_request">Statement request</option>
            </select>
          </div>
          <div className="tight"><button onClick={() => run(async () => {
            await api('/api/audits/reply-drafts', { body: draft });
            setOk('Draft prepared. Copy it out and send it yourself.');
          })}>Draft reply</button></div>
        </div>
        {!drafts ? <TableSkeleton /> : drafts.drafts.length === 0 ? <Empty>No drafts yet.</Empty> : drafts.drafts.map((d) => (
          <div key={d.id} className="card" style={{ background: '#faf9f6' }}>
            <div className="spread">
              <b>{d.subject || d.kind}</b>
              <span className="small"><Badge value={d.status} /> {stamp(d.created_at)}</span>
            </div>
            <pre className="small" style={{ whiteSpace: 'pre-wrap', margin: '8px 0' }}>{d.body}</pre>
            {d.status === 'draft' ? (
              <div className="row">
                <div className="tight"><button className="small" onClick={() => run(async () => {
                  await api(`/api/audits/reply-drafts/${d.id}/approve`, { method: 'POST' });
                  setOk('Approved for a person to send.');
                })}>Approve</button></div>
                <div className="tight"><button className="small" onClick={() => run(async () => {
                  await api(`/api/audits/reply-drafts/${d.id}/discard`, { method: 'POST' });
                  setOk('Draft discarded.');
                })}>Discard</button></div>
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </Page>
  );
}
