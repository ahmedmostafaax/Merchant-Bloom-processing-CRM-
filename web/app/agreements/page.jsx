'use client';

import { useEffect, useRef, useState } from 'react';
import { api, stamp, day } from '../../lib/api';
import { Page, Err, Empty, Badge, TableSkeleton } from '../ui';

export default function AgreementsPage() {
  const [agreements, setAgreements] = useState(null);
  const [docs, setDocs] = useState([]);
  const [users, setUsers] = useState([]);
  const [me, setMe] = useState(null);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState('');
  const [intake, setIntake] = useState({ legal_name: '', dba_name: '', legal_owner_name: '', tax_id_last4: '', contact_name: '', contact_email: '', location_name: '' });
  const [grantFor, setGrantFor] = useState({});
  const [preview, setPreview] = useState(null);
  const fileRef = useRef(null);
  const [upload, setUpload] = useState({ business_id: '', kind: 'tax' });

  async function load() {
    try {
      setAgreements((await api('/api/agreements')).agreements);
      setDocs((await api('/api/agreements/secure-documents')).documents);
      if (me?.role === 'OWNER') setUsers((await api('/api/users')).users);
      setError(null);
    } catch (err) { setError(err.message); }
  }
  useEffect(() => { api('/api/auth/me').then((d) => { setMe(d.user); }).catch(() => {}); }, []);
  useEffect(() => { if (me) load(); }, [me]);

  const isOwner = me?.role === 'OWNER';
  const isStaff = me && (me.role === 'OWNER' || me.role === 'EDITOR');

  async function submitIntake(e) {
    e.preventDefault(); setError(null); setMsg('');
    try {
      const r = await api('/api/agreements/intake', {
        body: {
          business: {
            legal_name: intake.legal_name, dba_name: intake.dba_name,
            legal_owner_name: intake.legal_owner_name, tax_id_last4: intake.tax_id_last4,
          },
          contacts: intake.contact_name ? [{ name: intake.contact_name, email: intake.contact_email, role: 'Primary' }] : [],
          locations: intake.location_name ? [{ name: intake.location_name }] : [],
        },
      });
      setMsg(`Merchant entered once. Business ${r.business.legal_name} is ready for an agreement.`);
      setUpload({ ...upload, business_id: r.business.id });
      setIntake({ legal_name: '', dba_name: '', legal_owner_name: '', tax_id_last4: '', contact_name: '', contact_email: '', location_name: '' });
      load();
    } catch (err) { setError(err.message); }
  }

  async function act(id, action, body = {}) {
    setError(null); setMsg('');
    try {
      await api(`/api/agreements/${id}/${action}`, { body });
      setMsg(`Agreement ${action} recorded.`);
      load();
    } catch (err) { setError(err.message); }
  }

  async function storeDocument(e) {
    e.preventDefault();
    const file = fileRef.current?.files?.[0];
    if (!file || !upload.business_id) { setError('Choose a business and a file'); return; }
    setError(null); setMsg('');
    try {
      const buf = await file.arrayBuffer();
      let binary = '';
      const bytes = new Uint8Array(buf);
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      await api('/api/agreements/secure-documents', {
        body: { business_id: upload.business_id, kind: upload.kind, name: file.name, mime_type: file.type || 'application/octet-stream', content_base64: btoa(binary) },
      });
      setMsg('Stored encrypted. Only the owner and people you grant can open it.');
      if (fileRef.current) fileRef.current.value = '';
      load();
    } catch (err) { setError(err.message); }
  }

  async function viewDoc(id) {
    setError(null);
    try { setPreview(await api(`/api/agreements/secure-documents/${id}/content`)); } catch (err) { setError(err.message); }
  }

  async function grant(id) {
    const userId = grantFor[id];
    if (!userId) return;
    setError(null);
    try {
      await api(`/api/agreements/secure-documents/${id}/grants`, { body: { user_id: userId, reason: 'Requested by the owner' } });
      setMsg('Access granted.');
      load();
    } catch (err) { setError(err.message); }
  }

  return (
    <Page title="Signing & vault" sub="The merchant is entered once, the agreement is versioned and signed, and identity, tax and bank files stay encrypted.">
      <Err error={error} />
      {msg ? <div className="notice ok">{msg}</div> : null}

      {isStaff ? (
        <div className="card">
          <h2>Enter a merchant once</h2>
          <form className="row" onSubmit={submitIntake}>
            <div><label>Legal name</label><input value={intake.legal_name} onChange={(e) => setIntake({ ...intake, legal_name: e.target.value })} required /></div>
            <div><label>DBA</label><input value={intake.dba_name} onChange={(e) => setIntake({ ...intake, dba_name: e.target.value })} /></div>
            <div><label>Legal owner</label><input value={intake.legal_owner_name} onChange={(e) => setIntake({ ...intake, legal_owner_name: e.target.value })} /></div>
            <div><label>Tax ID (last 4)</label><input value={intake.tax_id_last4} onChange={(e) => setIntake({ ...intake, tax_id_last4: e.target.value })} maxLength={4} /></div>
            <div><label>Contact</label><input value={intake.contact_name} onChange={(e) => setIntake({ ...intake, contact_name: e.target.value })} /></div>
            <div><label>Contact email</label><input value={intake.contact_email} onChange={(e) => setIntake({ ...intake, contact_email: e.target.value })} /></div>
            <div><label>Location</label><input value={intake.location_name} onChange={(e) => setIntake({ ...intake, location_name: e.target.value })} /></div>
            <div className="tight"><button className="primary">Save merchant</button></div>
          </form>
        </div>
      ) : null}

      <div className="card">
        <h2>Agreements</h2>
        {!agreements ? <TableSkeleton /> : agreements.length === 0 ? <Empty>No agreements yet.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Business</th><th>Version</th><th>Status</th><th>Envelope</th><th>Signed</th><th>Verified</th><th></th></tr></thead>
            <tbody>
              {agreements.map((a) => (
                <tr key={a.id}>
                  <td>{a.business_name}</td>
                  <td>v{a.version}</td>
                  <td><Badge value={a.status} /></td>
                  <td className="mono small">{a.envelope_id || '-'}</td>
                  <td className="small">{day(a.signed_at)}</td>
                  <td className="small">{day(a.verified_at)}</td>
                  <td>
                    {isStaff && a.status === 'draft' ? <button className="small" onClick={() => act(a.id, 'send')}>Send</button> : null}{' '}
                    {isStaff && a.status === 'sent' ? <button className="small primary" onClick={() => act(a.id, 'signed', {})}>Record signature</button> : null}{' '}
                    {isOwner && a.status === 'signed' ? <button className="small" onClick={() => act(a.id, 'countersign')}>Countersign</button> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>

      <div className="card">
        <h2>Protected documents</h2>
        <p className="small muted" style={{ marginTop: 0 }}>
          Encrypted at rest with a key held in the host environment. The list shows metadata only; opening a file is logged.
        </p>
        {isOwner ? (
          <form className="row" onSubmit={storeDocument} style={{ marginBottom: 12 }}>
            <div style={{ flex: '0 0 190px' }}><label>Kind</label>
              <select value={upload.kind} onChange={(e) => setUpload({ ...upload, kind: e.target.value })}>
                <option value="tax">Tax form</option>
                <option value="identity">Identity</option>
                <option value="bank">Bank evidence</option>
                <option value="agreement">Signed agreement</option>
                <option value="other">Other</option>
              </select>
            </div>
            <div><label>File</label><input type="file" ref={fileRef} /></div>
            <div className="tight"><button className="primary">Store encrypted</button></div>
          </form>
        ) : null}
        {docs.length === 0 ? <Empty>No protected documents in your scope.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Name</th><th>Kind</th><th>Business</th><th>Stored</th><th></th></tr></thead>
            <tbody>
              {docs.map((d) => (
                <tr key={d.id}>
                  <td>{d.name}</td><td><Badge value={d.kind} /></td><td>{d.business_name}</td>
                  <td className="small">{stamp(d.created_at)}</td>
                  <td>
                    <button className="small" onClick={() => viewDoc(d.id)}>Open</button>{' '}
                    {isOwner ? (
                      <>
                        <select className="small" value={grantFor[d.id] || ''} onChange={(e) => setGrantFor({ ...grantFor, [d.id]: e.target.value })} style={{ width: 150, display: 'inline-block' }}>
                          <option value="">Share with...</option>
                          {users.filter((u) => u.role !== 'OWNER').map((u) => <option key={u.id} value={u.id}>{u.email}</option>)}
                        </select>{' '}
                        <button className="small" onClick={() => grant(d.id)}>Grant</button>
                      </>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
        {preview ? (
          <div style={{ marginTop: 12 }}>
            <div className="spread"><h3 style={{ margin: 0 }}>{preview.document.name}</h3><button className="small" onClick={() => setPreview(null)}>Close</button></div>
            <pre>{preview.document.mime_type?.startsWith('text') ? atob(preview.content_base64) : `(${preview.document.mime_type}, ${preview.content_base64.length} base64 chars)`}</pre>
          </div>
        ) : null}
      </div>
    </Page>
  );
}
