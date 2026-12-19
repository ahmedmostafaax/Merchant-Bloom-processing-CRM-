'use client';

import { useEffect, useState } from 'react';
import { api, stamp } from '../../lib/api';
import { Page, Err, Badge, TableSkeleton } from '../ui';

export default function UsersPage() {
  const [users, setUsers] = useState(null);
  const [partners, setPartners] = useState([]);
  const [error, setError] = useState(null);
  const [msg, setMsg] = useState('');
  const [form, setForm] = useState({ email: '', name: '', role: 'ISO', partner_id: '', password: '' });

  async function load() {
    try {
      setUsers((await api('/api/users')).users);
      setPartners((await api('/api/partners')).partners);
    } catch (err) { setError(err.message); }
  }
  useEffect(() => { load(); }, []);

  async function create(e) {
    e.preventDefault(); setError(null); setMsg('');
    try {
      await api('/api/users', { body: { ...form, partner_id: form.partner_id || null } });
      setMsg('User created.');
      setForm({ email: '', name: '', role: 'ISO', partner_id: '', password: '' });
      load();
    } catch (err) { setError(err.message); }
  }

  async function act(id, action) {
    setError(null); setMsg('');
    try {
      await api(`/api/users/${id}/${action}`, { body: {} });
      setMsg(action === 'revoke' ? 'Access revoked. Every open session for that user stopped at once.' : 'Access restored.');
      load();
    } catch (err) { setError(err.message); }
  }

  return (
    <Page title="Users & access" sub="Roles are enforced on the server: lists, search, direct URLs, the API, exports and document previews.">
      <Err error={error} />
      {msg ? <div className="notice ok">{msg}</div> : null}

      <div className="card">
        <h2>Add a user</h2>
        <form className="row" onSubmit={create}>
          <div><label>Email</label><input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required /></div>
          <div><label>Name</label><input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></div>
          <div>
            <label>Role</label>
            <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
              <option value="OWNER">Owner</option>
              <option value="EDITOR">Editor</option>
              <option value="ISO">ISO partner (read-only)</option>
              <option value="REFERRAL">Referral partner (narrow)</option>
            </select>
          </div>
          {(form.role === 'ISO' || form.role === 'REFERRAL') ? (
            <div>
              <label>Partner</label>
              <select value={form.partner_id} onChange={(e) => setForm({ ...form, partner_id: e.target.value })} required>
                <option value="">Choose...</option>
                {partners.filter((p) => p.kind !== 'HOUSE').map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
          ) : null}
          <div><label>Password (10+ chars)</label><input type="text" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} required /></div>
          <div className="tight"><button className="primary">Create</button></div>
        </form>
      </div>

      <div className="card">
        <h2>Users</h2>
        {!users ? <TableSkeleton /> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Email</th><th>Role</th><th>Partner</th><th>Status</th><th>MFA</th><th>Last sign-in</th><th></th></tr></thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td>{u.email}</td>
                  <td>{u.role}</td>
                  <td>{u.partner_name || '-'}</td>
                  <td><Badge value={u.status} /></td>
                  <td>{u.mfa_enabled ? 'on' : 'off'}</td>
                  <td className="small">{stamp(u.last_login_at) || 'never'}</td>
                  <td>
                    {u.status === 'active'
                      ? <button className="small danger" onClick={() => act(u.id, 'revoke')}>Revoke</button>
                      : <button className="small" onClick={() => act(u.id, 'restore')}>Restore</button>}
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
