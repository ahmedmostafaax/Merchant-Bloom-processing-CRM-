'use client';

import { useEffect, useState } from 'react';
import { api, usd, stamp } from '../../lib/api';
import { Page, Err, Empty, Badge, TableSkeleton, useIncremental, ShowMore } from '../ui';

export default function ExceptionsPage() {
  const [data, setData] = useState(null);
  const queue = useIncremental(data ? data.exceptions : null, 25);
  const [error, setError] = useState(null);
  const [note, setNote] = useState({});
  const [msg, setMsg] = useState('');
  const [me, setMe] = useState(null);
  const [detail, setDetail] = useState(null);
  const [newNote, setNewNote] = useState('');

  async function load() {
    try { setData(await api('/api/exceptions')); } catch (err) { setError(err.message); }
  }
  useEffect(() => { api('/api/auth/me').then((d) => setMe(d.user)).catch(() => {}); load(); }, []);

  async function resolve(id) {
    setError(null); setMsg('');
    try {
      await api(`/api/exceptions/${id}/resolve`, { body: { note: note[id] || 'Resolved' } });
      setMsg('Exception resolved.');
      load();
    } catch (err) { setError(err.message); }
  }

  async function openHistory(id) {
    setError(null);
    try { setDetail(await api(`/api/exceptions/${id}`)); setNewNote(''); } catch (err) { setError(err.message); }
  }

  async function addNote() {
    setError(null); setMsg('');
    try {
      await api(`/api/exceptions/${detail.exception.id}/note`, { body: { note: newNote } });
      setNewNote('');
      openHistory(detail.exception.id);
      load();
    } catch (err) { setError(err.message); }
  }

  async function reopen() {
    setError(null); setMsg('');
    try {
      await api(`/api/exceptions/${detail.exception.id}/reopen`, { body: { note: newNote || 'Reopened' } });
      setMsg('Exception reopened and back in the queue.');
      setDetail(null);
      load();
    } catch (err) { setError(err.message); }
  }

  const canWrite = me && (me.role === 'OWNER' || me.role === 'EDITOR');

  return (
    <Page
      title="Exception queue"
      sub="Unresolved money stays here, visible, and is never spread across partners or the house by default."
    >
      <Err error={error} />
      {data && data.totals && data.totals.reversal_count ? (
        <div className="notice ok">
          {data.totals.reversal_count} reversal(s) with no reference, {usd(data.totals.reversal_cents)} to check.
          They are counted separately from money owed.
        </div>
      ) : null}
      {msg ? <div className="notice ok">{msg}</div> : null}

      {data ? (
        <div className="grid cols-3">
          <div className="stat">
            <div className="label">Open records</div>
            <div className="value">{data.totals.open_count}</div>
          </div>
          <div className="stat">
            <div className="label">Unresolved amount</div>
            <div className="value">{usd(data.totals.unresolved_cents)}</div>
            <div className="hint">Kept out of every pay order until resolved</div>
          </div>
        </div>
      ) : null}

      <div className="card" style={{ marginTop: 16 }}>
        {!data ? <TableSkeleton /> : data.exceptions.length === 0 ? <Empty>No exceptions. The book is clean.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Type</th><th>Processor</th><th>MID</th><th>Month</th><th className="num">Amount</th><th>Status</th><th>Why</th><th></th></tr></thead>
            <tbody>
              {queue.visible.map((e) => (
                <tr key={e.id}>
                  <td><span className={`badge ${e.type === 'HOUSE_ACCOUNT' ? 'info' : 'warn'}`}>{e.type.replaceAll('_', ' ')}</span></td>
                  <td>{e.processor}</td>
                  <td className="mono">{e.mid}</td>
                  <td>{e.month || '-'}</td>
                  <td className="num">{usd(e.amount_cents)}</td>
                  <td><Badge value={e.status} /></td>
                  <td className="small">{e.note}{e.resolution_note ? ` · ${e.resolution_note}` : ''}</td>
                  <td>
                    <div className="row" style={{ gap: 6 }}>
                      <button className="small" onClick={() => openHistory(e.id)}>History</button>
                      {e.status === 'open' && canWrite ? (
                        <>
                          <input
                            className="small"
                            aria-label={`How the ${String(e.type).replaceAll('_', ' ').toLowerCase()} line for ${e.processor} ${e.mid} was fixed`}
                            placeholder="How it was fixed (required)"
                            value={note[e.id] || ''}
                            onChange={(ev) => setNote({ ...note, [e.id]: ev.target.value })}
                            style={{ minWidth: 150 }}
                          />
                          <button
                            className="small"
                            disabled={!(note[e.id] || '').trim()}
                            title={!(note[e.id] || '').trim() ? 'Write how it was fixed first: the reason is the audit record' : undefined}
                            onClick={() => resolve(e.id)}
                          >
                            Resolve
                          </button>
                        </>
                      ) : <span className="tag">{stamp(e.resolved_at)}</span>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
          <ShowMore remaining={queue.remaining} shown={queue.shown} total={queue.total} onClick={queue.showMore} />
      </div>
      {detail ? (
        <div className="card">
          <div className="spread">
            <h2>{detail.exception.type.replaceAll('_', ' ')} · {detail.exception.processor} {detail.exception.mid}</h2>
            <button className="small" onClick={() => setDetail(null)}>Close</button>
          </div>
          <div className="table-wrap"><table>
            <thead><tr><th>When</th><th>Event</th><th>Who</th><th>Note</th></tr></thead>
            <tbody>
              {detail.events.map((ev) => (
                <tr key={ev.id}>
                  <td className="small">{stamp(ev.at)}</td>
                  <td><Badge value={ev.kind} /></td>
                  <td className="small">{ev.actor_email || 'import'}</td>
                  <td className="small">{ev.note || ''}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
          {canWrite ? (
            <div className="row" style={{ marginTop: 12 }}>
              <div><label>Add a note</label><input value={newNote} onChange={(e) => setNewNote(e.target.value)} /></div>
              <div className="tight"><button onClick={addNote} disabled={!newNote}>Save note</button></div>
              {detail.exception.status !== 'open' ? <div className="tight"><button onClick={reopen}>Reopen</button></div> : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </Page>
  );
}
