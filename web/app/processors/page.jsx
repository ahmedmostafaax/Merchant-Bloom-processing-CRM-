'use client';

import { useEffect, useState } from 'react';
import { api, stamp } from '../../lib/api';
import { Page, Err, Badge, Ok, TableSkeleton } from '../ui';

const AVAILABILITY_TONE = { yes: 'ok', no: 'bad', unverified: 'warn' };

function Availability({ value }) {
  return <span className={`badge ${AVAILABILITY_TONE[value] || ''}`}>{value}</span>;
}

export default function ProcessorsPage() {
  const [data, setData] = useState(null);
  const [providers, setProviders] = useState([]);
  const [me, setMe] = useState(null);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState('');
  const [edits, setEdits] = useState({});
  const [configs, setConfigs] = useState({});
  const [tests, setTests] = useState({});

  async function load() {
    try {
      setData(await api('/api/processors'));
      const p = await api('/api/processors/providers');
      setProviders(p.providers);
      setError(null);
    } catch (err) { setError(err.message); }
  }
  useEffect(() => { api('/api/auth/me').then((d) => setMe(d.user)).catch(() => {}); load(); }, []);

  const isOwner = me?.role === 'OWNER';
  const canSync = me?.role === 'OWNER' || me?.role === 'EDITOR';

  function field(source, key, value) {
    setEdits({ ...edits, [source.id]: { ...(edits[source.id] || {}), [key]: value } });
  }

  function config(provider, key, value) {
    setConfigs({ ...configs, [provider.key]: { ...(configs[provider.key] || {}), [key]: value } });
  }

  async function save(source) {
    setError(null); setMsg('');
    try {
      await api(`/api/processors/${source.id}`, { method: 'PATCH', body: edits[source.id] || {} });
      setMsg(`${source.processor} updated.`);
      setEdits({ ...edits, [source.id]: {} });
      load();
    } catch (err) { setError(err.message); }
  }

  async function setCap(source, dataType, available) {
    setError(null); setMsg('');
    try {
      await api(`/api/processors/${source.id}/capabilities`, { method: 'PUT', body: { capabilities: [{ data_type: dataType, available }] } });
      load();
    } catch (err) { setError(err.message); }
  }

  async function saveConfig(provider) {
    setError(null); setMsg('');
    const c = configs[provider.key] || {};
    try {
      await api(`/api/processors/providers/${provider.key}`, {
        method: 'PUT',
        body: {
          processor_name: c.processor_name ?? provider.processor_name,
          base_url: c.base_url ?? provider.config.base_url ?? undefined,
          auth_scheme: c.auth_scheme ?? provider.config.auth_scheme,
          auth_field: c.auth_field ?? provider.config.auth_field ?? undefined,
          endpoints: c.endpoints ? { residual: c.endpoints } : undefined,
          pagination: c.pagination_style ? { style: c.pagination_style, param: c.pagination_param || undefined } : undefined,
        },
      });
      setMsg(`${provider.label} configuration saved.`);
      load();
    } catch (err) { setError(err.message); }
  }

  async function saveCredential(provider) {
    setError(null); setMsg('');
    const c = configs[provider.key] || {};
    if (!c.credential) { setError('Enter the credential before saving it.'); return; }
    try {
      await api(`/api/processors/providers/${provider.key}/credential`, { method: 'PUT', body: { fields: { [c.credential_field || 'credential']: c.credential } } });
      setConfigs({ ...configs, [provider.key]: { ...c, credential: '' } });
      setMsg(`${provider.label} credential stored encrypted. It is never shown again.`);
      load();
    } catch (err) { setError(err.message); }
  }

  async function saveSftp(provider) {
    setError(null); setMsg('');
    const c = configs[provider.key] || {};
    try {
      await api(`/api/processors/providers/${provider.key}/sftp`, {
        method: 'PUT',
        body: {
          sftp: {
            host: c.sftp_host ?? provider.config.sftp?.host,
            port: c.sftp_port ?? provider.config.sftp?.port,
            username: c.sftp_username ?? provider.config.sftp?.username,
            directory: c.sftp_directory ?? provider.config.sftp?.directory,
          },
        },
      });
      if (c.sftp_password) {
        await api(`/api/processors/providers/${provider.key}/credential`, { method: 'PUT', body: { fields: { password: c.sftp_password } } });
        setConfigs({ ...configs, [provider.key]: { ...c, sftp_password: '' } });
      }
      setMsg(`${provider.label} SFTP settings saved.`);
      load();
    } catch (err) { setError(err.message); }
  }

  async function fetchDay(provider) {
    setError(null); setMsg('');
    const c = configs[provider.key] || {};
    try {
      const r = await api(`/api/processors/providers/${provider.key}/sftp/fetch`, { method: 'POST', body: { date: c.sftp_date || undefined } });
      setMsg(`Fetch ${r.run.status}: ${r.run.rows_accepted} posted, ${r.run.rows_rejected} rejected.`);
      load();
    } catch (err) { setError(err.message); }
  }

  async function test(provider) {
    setError(null); setMsg('');
    try {
      const r = await api(`/api/processors/providers/${provider.key}/test`, { method: 'POST' });
      setTests({ ...tests, [provider.key]: r.result });
      load();
    } catch (err) { setError(err.message); }
  }

  return (
    <Page title="Processor sources" sub="Three separate processor sources. Each feed is recorded on its own: a connection or an account does not prove entitlement to any of them.">
      <Err error={error} />
      {msg ? <Ok message={msg} /> : null}

      {!providers.length ? <TableSkeleton rows={6} cols={4} /> : providers.map((p) => (
        <div className="card" key={p.key}>
          <div className="spread">
            <h2 style={{ margin: 0 }}>{p.label}</h2>
            <div>
              <span className="tag">transport in use: {p.transport_in_use}</span>{' '}
              {p.config?.has_credential && p.config?.last_test_status === 'ok'
                ? <Badge value="api connected" />
                : (p.transports.api.available ? <Badge value="api documented" /> : <Badge value="api not documented" />)}
            </div>
          </div>
          <p className="small muted">{p.proposal_note}</p>

          <div className="table-wrap"><table>
            <tbody>
              <tr><th style={{ width: 190 }}>Rows carry the name</th><td className="mono">{p.processor_name}</td></tr>
              <tr><th>Last sync</th><td>{p.last_sync_at ? stamp(p.last_sync_at) : 'never'}</td></tr>
              <tr><th>Last error</th><td className="small">{p.last_error || '-'}</td></tr>
              <tr>
                <th>API transport</th>
                <td className="small">
                  {p.config?.has_credential && p.config?.last_test_status === 'ok'
                    ? 'Connected: the last test was accepted by the provider.'
                    : `Not connected. ${p.api_missing.length ? `Missing: ${p.api_missing.join(', ')}.` : 'Nothing is missing; run Test connection.'}`}
                </td>
              </tr>
            </tbody>
          </table></div>

          <h3>Capability matrix</h3>
          <div className="table-wrap"><table>
            <thead><tr><th>Data</th><th>File / CSV</th><th>API</th><th>Note</th></tr></thead>
            <tbody>
              {p.capabilities.map((c) => (
                <tr key={c.data_type}>
                  <td>{c.label}</td>
                  <td><Availability value={c.file} /></td>
                  <td>
                    <Availability value={c.api} />
                    {c.api_documented ? <span className="small muted"> documented</span> : null}
                    {c.syncs ? <span className="small"> · posts</span> : null}
                  </td>
                  <td className="small">{c.note || ''}</td>
                </tr>
              ))}
            </tbody>
          </table></div>

          {p.feeds && p.feeds.length ? (
            <details style={{ marginTop: 10 }}>
              <summary className="small">Documented API endpoints used by this adapter ({p.feeds.length})</summary>
              <div className="table-wrap"><table>
                <thead><tr><th>Data</th><th>Method</th><th>Path</th><th>Params</th><th>Source</th></tr></thead>
                <tbody>
                  {p.feeds.map((f) => (
                    <tr key={f.data_type}>
                      <td>{f.data_type.replaceAll('_', ' ')}</td>
                      <td className="mono">{f.method}</td>
                      <td className="mono small">{f.path}</td>
                      <td className="small">{(f.params || []).join(', ') || '-'}</td>
                      <td className="small"><a href={f.source} target="_blank" rel="noreferrer">docs</a></td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
              {p.feeds.some((f) => f.note) ? (
                <ul className="small">
                  {p.feeds.filter((f) => f.note).map((f) => <li key={`n-${f.data_type}`}>{f.data_type}: {f.note}</li>)}
                </ul>
              ) : null}
            </details>
          ) : null}

          {p.sftp ? (
            <details style={{ marginTop: 10 }}>
              <summary className="small">SFTP file feeds (documented; {p.config?.sftp?.host ? 'configured' : 'not configured yet'})</summary>
              <p className="small muted">{p.sftp.note}</p>
              <div className="table-wrap"><table>
                <tbody>
                  {Object.entries(p.sftp.files || {}).map(([kind, path]) => (
                    <tr key={kind}><th style={{ width: 180 }}>{kind.replaceAll('_', ' ')}</th><td className="mono small">{path}</td></tr>
                  ))}
                </tbody>
              </table></div>
              <p className="small">Needs from the client: {(p.sftp.required_config || []).join(', ')}.</p>
              {isOwner ? (
                <div className="row" style={{ marginTop: 8 }}>
                  <div style={{ flex: '0 0 200px' }}>
                    <label>Host</label>
                    <input value={configs[p.key]?.sftp_host ?? (p.config.sftp?.host || '')} onChange={(e) => config(p, 'sftp_host', e.target.value)} />
                  </div>
                  <div style={{ flex: '0 0 90px' }}>
                    <label>Port</label>
                    <input value={configs[p.key]?.sftp_port ?? (p.config.sftp?.port || '')} onChange={(e) => config(p, 'sftp_port', e.target.value)} />
                  </div>
                  <div style={{ flex: '0 0 160px' }}>
                    <label>Username</label>
                    <input value={configs[p.key]?.sftp_username ?? (p.config.sftp?.username || '')} onChange={(e) => config(p, 'sftp_username', e.target.value)} />
                  </div>
                  <div style={{ flex: '0 0 140px' }}>
                    <label>Directory</label>
                    <input value={configs[p.key]?.sftp_directory ?? (p.config.sftp?.directory || '')} onChange={(e) => config(p, 'sftp_directory', e.target.value)} />
                  </div>
                  <div style={{ flex: '0 0 150px' }}>
                    <label>Password</label>
                    <input type="password" placeholder={p.config.has_credential ? 'stored' : 'not set'} value={configs[p.key]?.sftp_password ?? ''} onChange={(e) => config(p, 'sftp_password', e.target.value)} />
                  </div>
                  <div className="tight"><button onClick={() => saveSftp(p)}>Save SFTP</button></div>
                </div>
              ) : null}
              {canSync ? (
                <div className="row" style={{ marginTop: 8 }}>
                  <div style={{ flex: '0 0 170px' }}>
                    <label>Fetch the files for</label>
                    <input type="date" value={configs[p.key]?.sftp_date ?? ''} onChange={(e) => config(p, 'sftp_date', e.target.value)} />
                  </div>
                  <div className="tight"><button className="primary" onClick={() => fetchDay(p)}>Fetch a day</button></div>
                </div>
              ) : null}
            </details>
          ) : null}

          {!p.transports.api.available ? (
            <details style={{ marginTop: 10 }}>
              <summary className="small">What this provider must hand over before the API transport can be switched on</summary>
              <ul className="small">
                {p.transports.api.pending.map((item) => <li key={item}>{item}</li>)}
              </ul>
            </details>
          ) : null}

          {isOwner ? (
            <>
              <h3>Connection settings</h3>
              <p className="small muted">The base URL, auth scheme, header name, endpoint path, pagination style and field names come from the provider&apos;s own documentation. Nothing here is guessed: an empty field keeps the API transport switched off.</p>
              <div className="row">
                <div style={{ flex: '0 0 120px' }}>
                  <label>Row name</label>
                  <input value={configs[p.key]?.processor_name ?? p.processor_name} onChange={(e) => config(p, 'processor_name', e.target.value)} />
                </div>
                <div><label>Base URL</label><input placeholder="from the provider documentation" value={configs[p.key]?.base_url ?? (p.config.base_url || '')} onChange={(e) => config(p, 'base_url', e.target.value)} /></div>
                <div style={{ flex: '0 0 150px' }}>
                  <label>Auth scheme</label>
                  <select value={configs[p.key]?.auth_scheme ?? p.config.auth_scheme} onChange={(e) => config(p, 'auth_scheme', e.target.value)}>
                    <option value="unverified">unverified</option><option value="header">header</option><option value="bearer">bearer</option><option value="query">query</option><option value="basic">basic</option>
                  </select>
                </div>
                <div style={{ flex: '0 0 160px' }}>
                  <label>Header / param</label>
                  <input value={configs[p.key]?.auth_field ?? (p.config.auth_field || '')} onChange={(e) => config(p, 'auth_field', e.target.value)} />
                </div>
              </div>
              <div className="row" style={{ marginTop: 8 }}>
                <div style={{ flex: '0 0 220px' }}>
                  <label>Residual endpoint path</label>
                  <input value={configs[p.key]?.endpoints ?? (p.config.endpoints?.residual || '')} onChange={(e) => config(p, 'endpoints', e.target.value)} />
                </div>
                <div style={{ flex: '0 0 150px' }}>
                  <label>Pagination</label>
                  <select value={configs[p.key]?.pagination_style ?? (p.config.pagination?.style || 'unverified')} onChange={(e) => config(p, 'pagination_style', e.target.value)}>
                    <option value="unverified">unverified</option><option value="page">page</option><option value="cursor">cursor</option><option value="offset">offset</option><option value="none">none</option>
                  </select>
                </div>
                <div style={{ flex: '0 0 150px' }}>
                  <label>Page parameter</label>
                  <input value={configs[p.key]?.pagination_param ?? (p.config.pagination?.param || '')} onChange={(e) => config(p, 'pagination_param', e.target.value)} />
                </div>
                <div className="tight"><button onClick={() => saveConfig(p)}>Save settings</button></div>
              </div>
              <div className="row" style={{ marginTop: 8 }}>
                <div style={{ flex: '0 0 180px' }}>
                  <label>Credential field name</label>
                  <input placeholder="as named in the docs" value={configs[p.key]?.credential_field ?? (p.config.credential_fields?.[0] || '')} onChange={(e) => config(p, 'credential_field', e.target.value)} />
                </div>
                <div><label>Credential value</label><input type="password" placeholder={p.config.has_credential ? 'stored - enter a new value to replace it' : 'not set'} value={configs[p.key]?.credential ?? ''} onChange={(e) => config(p, 'credential', e.target.value)} /></div>
                <div className="tight"><button onClick={() => saveCredential(p)}>Store encrypted</button></div>
                <div className="tight"><button className="primary" onClick={() => test(p)}>Test connection</button></div>
              </div>
              {tests[p.key] ? (
                <div className={`notice ${tests[p.key].ok ? 'ok' : 'warn'}`} style={{ marginTop: 8 }}>
                  <strong>{tests[p.key].status}</strong> {tests[p.key].detail}
                </div>
              ) : null}
            </>
          ) : null}

          <h3>Recent sync runs</h3>
          {!p.runs.length ? <p className="small muted">No sync has run yet.</p> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Started</th><th>Transport</th><th>Status</th><th className="num">Fetched</th><th className="num">Accepted</th><th className="num">Rejected</th><th>Reason</th></tr></thead>
              <tbody>
                {p.runs.map((r) => (
                  <tr key={r.id}>
                    <td className="small">{stamp(r.started_at)}</td>
                    <td>{r.transport}</td>
                    <td><Badge value={r.status} /></td>
                    <td className="num">{r.rows_fetched}</td>
                    <td className="num">{r.rows_accepted}</td>
                    <td className="num">{r.rows_rejected}</td>
                    <td className="small">{r.reject_reason || '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
          {canSync ? (
            <p className="small muted">The file transport runs from Imports today: upload the provider&apos;s CSV there. The API transport has no Sync button until its configuration is complete.</p>
          ) : null}
        </div>
      ))}

      {data?.sources?.length ? <h2 style={{ marginTop: 24 }}>Entitlement record</h2> : null}
      {data ? data.sources.map((s) => (
        <div className="card" key={s.id}>
          <div className="spread">
            <h2 style={{ margin: 0 }}>{s.processor}</h2>
            <div><Badge value={s.entitlement_status} /> <span className="tag">{s.access_method}</span></div>
          </div>
          <p className="small muted">{s.notes}</p>
          <div className="table-wrap"><table>
            <tbody>
              <tr><th style={{ width: 180 }}>Credentials needed</th><td>{s.credentials_needed || '-'}</td></tr>
              <tr><th>Latency</th><td>{s.latency_note || '-'}</td></tr>
              <tr><th>History</th><td>{s.history_note || '-'}</td></tr>
              <tr><th>Cost</th><td>{s.cost_note || '-'}</td></tr>
              <tr><th>Verified</th><td>{s.verified_at ? `${stamp(s.verified_at)} · ${s.verified_by_email}` : 'not yet'}</td></tr>
            </tbody>
          </table></div>
          <h3>Data available</h3>
          <div className="table-wrap"><table>
            <thead><tr><th>Data</th><th>Available</th><th>Method</th><th>Note</th></tr></thead>
            <tbody>
              {s.capabilities.map((c) => (
                <tr key={c.id}>
                  <td>{c.data_type.replaceAll('_', ' ')}</td>
                  <td>
                    {isOwner ? (
                      <select value={c.available} onChange={(e) => setCap(s, c.data_type, e.target.value)} style={{ width: 110 }}>
                        <option value="yes">yes</option><option value="no">no</option><option value="unknown">unknown</option>
                      </select>
                    ) : <Badge value={c.available} />}
                  </td>
                  <td className="small">{c.method || '-'}</td>
                  <td className="small">{c.notes || ''}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
          {isOwner ? (
            <div className="row" style={{ marginTop: 12 }}>
              <div style={{ flex: '0 0 140px' }}>
                <label>Access method</label>
                <select value={(edits[s.id]?.access_method) ?? s.access_method} onChange={(e) => field(s, 'access_method', e.target.value)}>
                  <option value="api">api</option><option value="file">file</option><option value="manual">manual</option><option value="unknown">unknown</option>
                </select>
              </div>
              <div style={{ flex: '0 0 160px' }}>
                <label>Entitlement</label>
                <select value={(edits[s.id]?.entitlement_status) ?? s.entitlement_status} onChange={(e) => field(s, 'entitlement_status', e.target.value)}>
                  <option value="unconfirmed">unconfirmed</option><option value="confirmed">confirmed</option><option value="denied">denied</option>
                </select>
              </div>
              <div><label>Latency note</label><input value={(edits[s.id]?.latency_note) ?? (s.latency_note || '')} onChange={(e) => field(s, 'latency_note', e.target.value)} /></div>
              <div className="tight"><button className="primary" onClick={() => save(s)}>Save</button></div>
            </div>
          ) : null}
        </div>
      )) : null}
    </Page>
  );
}
