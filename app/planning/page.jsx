'use client';

import { useEffect, useState } from 'react';
import { api, usd, stamp, pct } from '../../lib/api';
import { Page, Err, Ok, Empty, Stat, Badge, TableSkeleton } from '../ui';

export default function PlanningPage() {
  const [sims, setSims] = useState(null);
  const [partners, setPartners] = useState([]);
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState(null);
  const [ok, setOk] = useState(null);
  const [form, setForm] = useState({ kind: 'schedule_a', partner_id: '', from_pct: 40, to_pct: 45, title: '' });
  const [openSim, setOpenSim] = useState(null);
  const [contForm, setContForm] = useState({ scope: 'processor', key: '', standby_contact: '', manual_fallback: '', steps: '' });

  async function load() {
    try {
      const [s, c] = await Promise.all([api('/api/planning/simulations'), api('/api/planning/continuity')]);
      setSims(s); setPlan(c); setError(null);
    } catch (err) { setError(err.message); }
  }
  useEffect(() => { load(); api('/api/partners').then((d) => setPartners(d.partners)).catch(() => {}); }, []);

  async function run(fn) {
    setError(null); setOk(null);
    try { await fn(); await load(); } catch (err) { setError(err.message); }
  }

  return (
    <Page
      title="Planning"
      sub="Try a rule change against what already happened without touching a single booked line, and keep a written fallback for every feed and every person."
    >
      <Err error={error} />
      <Ok message={ok} />

      <div className="grid cols-4">
        <Stat label="Simulations" value={sims ? sims.simulations.length : '-'} hint="what-if only" />
        <Stat label="Continuity plans" value={plan ? plan.summary.plans : '-'} hint={plan ? `${plan.summary.ready} ready` : ''} />
        <Stat label="Feeds with no plan" value={plan ? plan.summary.processors_without_plan : '-'} hint="no written fallback" />
        <Stat label="Never rehearsed" value={plan ? plan.summary.never_rehearsed : '-'} hint="a plan nobody has tried" />
      </div>

      <div className="card">
        <h2>Change simulation</h2>
        <div className="row">
          <div style={{ flex: '0 0 160px' }}><label>Kind</label>
            <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
              <option value="schedule_a">Schedule A share</option>
              <option value="partner_split">Partner split</option>
            </select>
          </div>
          {form.kind === 'partner_split' ? (
            <div style={{ flex: '0 0 190px' }}><label>Partner</label>
              <select value={form.partner_id} onChange={(e) => setForm({ ...form, partner_id: e.target.value })}>
                <option value="">Pick a partner</option>
                {partners.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
          ) : null}
          <div style={{ flex: '0 0 100px' }}><label>From %</label><input value={form.from_pct} onChange={(e) => setForm({ ...form, from_pct: e.target.value })} /></div>
          <div style={{ flex: '0 0 100px' }}><label>To %</label><input value={form.to_pct} onChange={(e) => setForm({ ...form, to_pct: e.target.value })} /></div>
          <div style={{ flex: '1 1 180px' }}><label>Title</label><input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Raise the house share" /></div>
          <div className="tight"><button onClick={() => run(async () => {
            await api('/api/planning/simulations', {
              body: {
                kind: form.kind,
                title: form.title || null,
                params: { from_pct: Number(form.from_pct), to_pct: Number(form.to_pct), partner_id: form.partner_id || undefined },
              },
            });
            setOk('Simulated. Nothing was written to the book.');
          })}>Simulate</button></div>
        </div>

        {!sims ? <TableSkeleton /> : sims.simulations.length === 0 ? <Empty>No simulations yet.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Created</th><th>Kind</th><th>Change</th><th className="num">Base</th><th className="num">Now</th><th className="num">After</th><th className="num">Delta</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {sims.simulations.map((s) => (
                <tr key={s.id}>
                  <td className="small">{stamp(s.created_at)}</td>
                  <td>{s.kind === 'schedule_a' ? 'Schedule A' : 'Partner split'}</td>
                  <td>{pct(s.params.from_pct)} to {pct(s.params.to_pct)}</td>
                  <td className="num">{usd(s.result.totals.base_cents)}</td>
                  <td className="num">{usd(s.result.totals.current_cents)}</td>
                  <td className="num">{usd(s.result.totals.simulated_cents)}</td>
                  <td className="num">{usd(s.result.totals.delta_cents)}</td>
                  <td><Badge value={s.status} /></td>
                  <td>
                    <button className="small" onClick={() => setOpenSim(openSim === s.id ? null : s.id)}>{openSim === s.id ? 'Hide' : 'Months'}</button>
                    {s.status === 'draft' ? (
                      <button className="small" style={{ marginLeft: 6 }} onClick={() => run(async () => {
                        await api(`/api/planning/simulations/${s.id}/decide`, { body: { decision: 'accept', effective_from: '2027-01-01' } });
                        setOk('Accepted from 2027-01-01. Past months are unchanged.');
                      })}>Accept</button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
        {openSim ? (
          <div className="table-wrap"><table style={{ marginTop: 10 }}>
            <thead><tr><th>Month</th><th className="num">Base</th><th className="num">Now</th><th className="num">After</th><th className="num">Delta</th></tr></thead>
            <tbody>
              {(sims.simulations.find((s) => s.id === openSim)?.result.months || []).map((m) => (
                <tr key={m.month}>
                  <td>{m.month}</td>
                  <td className="num">{usd(m.base_cents)}</td>
                  <td className="num">{usd(m.current_cents)}</td>
                  <td className="num">{usd(m.simulated_cents)}</td>
                  <td className="num">{usd(m.delta_cents)}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        ) : null}
      </div>

      <div className="card">
        <h2>Continuity: what happens when a feed or a person disappears</h2>
        <div className="row">
          <div style={{ flex: '0 0 130px' }}><label>Scope</label>
            <select value={contForm.scope} onChange={(e) => setContForm({ ...contForm, scope: e.target.value })}>
              <option value="processor">Processor</option>
              <option value="employee">Employee</option>
            </select>
          </div>
          <div style={{ flex: '0 0 170px' }}><label>Key</label><input value={contForm.key} onChange={(e) => setContForm({ ...contForm, key: e.target.value })} placeholder="PayArc" /></div>
          <div style={{ flex: '0 0 220px' }}><label>Standby contact</label><input value={contForm.standby_contact} onChange={(e) => setContForm({ ...contForm, standby_contact: e.target.value })} /></div>
          <div style={{ flex: '1 1 260px' }}><label>Manual fallback</label><input value={contForm.manual_fallback} onChange={(e) => setContForm({ ...contForm, manual_fallback: e.target.value })} placeholder="Import the portal CSV by hand" /></div>
          <div style={{ flex: '1 1 220px' }}><label>Steps (one per line)</label><input value={contForm.steps} onChange={(e) => setContForm({ ...contForm, steps: e.target.value })} /></div>
          <div className="tight"><button onClick={() => run(async () => {
            await api('/api/planning/continuity', {
              body: {
                scope: contForm.scope, key: contForm.key, standby_contact: contForm.standby_contact,
                manual_fallback: contForm.manual_fallback,
                recovery_steps: contForm.steps.split('\n').map((s) => s.trim()).filter(Boolean),
              },
            });
            setOk('Plan saved.');
          })}>Save plan</button></div>
        </div>

        {!plan ? <TableSkeleton /> : (
          <>
            <div className="table-wrap"><table>
              <thead><tr><th>Scope</th><th>Key</th><th>Standby</th><th>Fallback</th><th>Steps</th><th>Ready</th><th>Last rehearsal</th><th></th></tr></thead>
              <tbody>
                {plan.plans.map((p) => (
                  <tr key={p.id}>
                    <td>{p.scope}</td><td>{p.key}</td>
                    <td className="small">{p.standby_contact || '-'}</td>
                    <td className="small">{p.manual_fallback || '-'}</td>
                    <td className="num">{p.recovery_steps.length}</td>
                    <td><Badge value={p.ready ? 'ready' : 'gap'} /></td>
                    <td className="small">{p.last_rehearsal_at ? `${stamp(p.last_rehearsal_at)} (${p.last_rehearsal_outcome})` : 'never'}</td>
                    <td><button className="small" onClick={() => run(async () => {
                      await api(`/api/planning/continuity/${p.id}/rehearse`, { body: { outcome: 'passed', notes: 'Rehearsed from the planning screen' } });
                      setOk('Rehearsal logged.');
                    })}>Rehearse</button></td>
                  </tr>
                ))}
              </tbody>
            </table></div>
            {plan.plans.some((p) => !p.ready) ? (
              <p className="small muted">
                Gaps: {plan.plans.filter((p) => !p.ready).map((p) => `${p.key} (${p.gaps.join(', ')})`).join('; ')}.
              </p>
            ) : null}
            <h3>Processor coverage</h3>
            <div className="table-wrap"><table>
              <thead><tr><th>Processor</th><th>Has a plan</th><th>Ready</th></tr></thead>
              <tbody>
                {plan.processor_coverage.map((p) => (
                  <tr key={p.processor}>
                    <td>{p.processor}</td>
                    <td>{p.has_plan ? 'yes' : 'no'}</td>
                    <td>{p.has_plan ? <Badge value={p.ready ? 'ready' : 'gap'} /> : <Badge value="missing" />}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          </>
        )}
      </div>
    </Page>
  );
}
