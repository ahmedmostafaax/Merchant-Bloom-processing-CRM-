'use client';

import { useEffect, useState } from 'react';
import { api, usd, stamp, day } from '../../lib/api';
import { Page, Err, Empty, Badge, TableSkeleton } from '../ui';

export default function SupportPage() {
  const [cases, setCases] = useState(null);
  const [disputes, setDisputes] = useState([]);
  const [equipment, setEquipment] = useState([]);
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState('');
  const [form, setForm] = useState({ subject: '', body: '', from_email: '' });
  const [note, setNote] = useState('');
  const [dispute, setDispute] = useState({ case_number: '', amount_usd: '', received_at: '', evidence_due_at: '', source_timezone: 'America/New_York' });

  async function load() {
    try {
      setCases((await api('/api/support/cases')).cases);
      setDisputes((await api('/api/support/disputes')).disputes);
      setEquipment((await api('/api/support/equipment')).equipment);
      setError(null);
    } catch (err) { setError(err.message); }
  }
  useEffect(() => { load(); }, []);

  async function route(e) {
    e.preventDefault(); setError(null); setMsg('');
    try {
      const r = await api('/api/support/route', { body: form });
      setMsg(r.routing.route_status === 'routed' ? `Routed: ${r.routing.reason}` : `Needs review: ${r.routing.reason}`);
      setForm({ subject: '', body: '', from_email: '' });
      load();
    } catch (err) { setError(err.message); }
  }

  async function open(id) {
    setError(null);
    try { setDetail(await api(`/api/support/cases/${id}`)); } catch (err) { setError(err.message); }
  }

  async function act(id, action, body = {}) {
    setError(null); setMsg('');
    try {
      await api(`/api/support/cases/${id}/${action}`, { body });
      setNote('');
      load(); open(id);
    } catch (err) { setError(err.message); }
  }

  async function addDispute(e) {
    e.preventDefault(); setError(null); setMsg('');
    try {
      await api('/api/support/disputes', { body: dispute });
      setMsg('Dispute recorded with its evidence deadline.');
      setDispute({ case_number: '', amount_usd: '', received_at: '', evidence_due_at: '', source_timezone: 'America/New_York' });
      load();
    } catch (err) { setError(err.message); }
  }

  return (
    <Page title="Support, disputes & equipment" sub="Mail routes to one merchant and MID; anything ambiguous waits for a person. Chargebacks keep their deadline in the processor's own time zone.">
      <Err error={error} />
      {msg ? <div className="notice ok">{msg}</div> : null}

      <div className="card">
        <h2>Route an inbound message</h2>
        <form className="row" onSubmit={route}>
          <div><label>Subject</label><input value={form.subject} onChange={(e) => setForm({ ...form, subject: e.target.value })} required /></div>
          <div style={{ flex: '2 1 260px' }}><label>Body</label><input value={form.body} onChange={(e) => setForm({ ...form, body: e.target.value })} /></div>
          <div><label>From</label><input value={form.from_email} onChange={(e) => setForm({ ...form, from_email: e.target.value })} /></div>
          <div className="tight"><button className="primary">Route</button></div>
        </form>
      </div>

      <div className="card">
        <h2>Cases</h2>
        {!cases ? <TableSkeleton /> : cases.length === 0 ? <Empty>No cases yet.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Subject</th><th>Merchant</th><th>Route</th><th>Priority</th><th>Target</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {cases.map((c) => (
                <tr key={c.id}>
                  <td>{c.subject}</td>
                  <td className="small">{c.business_name || '-'}{c.mid ? ` · ${c.processor} ${c.mid}` : ''}</td>
                  <td><Badge value={c.route_status} /></td>
                  <td>{c.priority}</td>
                  <td className="small">{stamp(c.response_target_at)}{c.overdue ? <div className="badge bad">overdue</div> : null}</td>
                  <td><Badge value={c.status} /></td>
                  <td><button className="small" onClick={() => open(c.id)}>Open</button></td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>

      {detail ? (
        <div className="card">
          <div className="spread">
            <h2>{detail.case.subject}</h2>
            <button className="small" onClick={() => setDetail(null)}>Close</button>
          </div>
          <h3>Checklist</h3>
          <ul style={{ paddingLeft: 18 }}>
            {detail.case.checklist.map((item, i) => (
              <li key={item.label}>
                <label style={{ display: 'inline', fontWeight: 400 }}>
                  <input type="checkbox" checked={item.done} onChange={(e) => act(detail.case.id, 'check', { index: i, done: e.target.checked })} style={{ width: 'auto', marginRight: 6 }} />
                  {item.label} {item.done ? <span className="tag">by {item.done_by}</span> : null}
                </label>
              </li>
            ))}
          </ul>
          <div className="row">
            <div><label>Response or note</label><input value={note} onChange={(e) => setNote(e.target.value)} /></div>
            <div className="tight"><button onClick={() => act(detail.case.id, 'respond', { note })}>Record response</button></div>
            <div className="tight"><button onClick={() => act(detail.case.id, 'escalate', { note })}>Escalate</button></div>
            <div className="tight"><button className="primary" onClick={() => act(detail.case.id, 'resolve', { note })}>Resolve</button></div>
          </div>
          <h3>History</h3>
          <div className="table-wrap"><table>
            <thead><tr><th>When</th><th>Event</th><th>Who</th><th>Note</th></tr></thead>
            <tbody>
              {detail.events.map((e) => (
                <tr key={e.id}><td className="small">{stamp(e.at)}</td><td>{e.kind}</td><td className="small">{e.actor_email || ''}</td><td className="small">{e.note || ''}</td></tr>
              ))}
            </tbody>
          </table></div>
        </div>
      ) : null}

      <div className="grid cols-2">
        <div className="card">
          <h2>Disputes</h2>
          <form className="row" onSubmit={addDispute} style={{ marginBottom: 10 }}>
            <div style={{ flex: '0 0 110px' }}><label>Case #</label><input value={dispute.case_number} onChange={(e) => setDispute({ ...dispute, case_number: e.target.value })} required /></div>
            <div style={{ flex: '0 0 90px' }}><label>USD</label><input value={dispute.amount_usd} onChange={(e) => setDispute({ ...dispute, amount_usd: e.target.value })} required /></div>
            <div><label>Received</label><input type="date" value={dispute.received_at} onChange={(e) => setDispute({ ...dispute, received_at: e.target.value })} /></div>
            <div><label>Evidence due</label><input type="date" value={dispute.evidence_due_at} onChange={(e) => setDispute({ ...dispute, evidence_due_at: e.target.value })} /></div>
            <div className="tight"><button className="primary">Add</button></div>
          </form>
          {disputes.length === 0 ? <Empty>No disputes.</Empty> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Case</th><th className="num">Amount</th><th>Due</th><th>Outcome</th></tr></thead>
              <tbody>
                {disputes.map((d) => (
                  <tr key={d.id}>
                    <td className="mono small">{d.case_number}</td>
                    <td className="num">{usd(d.amount_cents)}</td>
                    <td className="small">{day(d.evidence_due_at)}{d.overdue ? <div className="badge bad">overdue</div> : null}</td>
                    <td><Badge value={d.outcome} /></td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
        </div>

        <div className="card">
          <h2>Equipment</h2>
          {equipment.length === 0 ? <Empty>No terminals recorded.</Empty> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Serial</th><th>Merchant</th><th>Status</th><th className="num">Replacement</th><th>Exit</th></tr></thead>
              <tbody>
                {equipment.map((e) => (
                  <tr key={e.id}>
                    <td className="mono small">{e.serial}</td>
                    <td className="small">{e.business_name} · {e.processor} {e.mid}</td>
                    <td><Badge value={e.status} /></td>
                    <td className="num">{e.replacement_cost_cents ? usd(e.replacement_cost_cents) : ''}</td>
                    <td className="small">{day(e.contract_exit_on)}</td>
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
