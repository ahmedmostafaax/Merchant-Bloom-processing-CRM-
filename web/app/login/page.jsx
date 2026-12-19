'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '../../lib/api';
import { Spinner } from '../ui';

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('owner@merchantbloom.test');
  const [password, setPassword] = useState('Bloom-Demo-2026!');
  const [totp, setTotp] = useState('');
  const [needMfa, setNeedMfa] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      await api('/api/auth/login', { body: { email, password, totp } });
      router.replace('/');
      router.refresh();
    } catch (err) {
      if (err.message === 'mfa_required' || (err.details && err.details.mfa)) setNeedMfa(true);
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <form className="login-card" onSubmit={submit}>
        <h1>Merchant Bloom</h1>
        <p className="sub">Processing CRM pilot. Synthetic data only.</p>
        {error ? <div className="notice err">{error}</div> : null}
        <div className="field">
          <label>Email</label>
          <input value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" disabled={busy} />
        </div>
        <div className="field">
          <label>Password</label>
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" disabled={busy} />
        </div>
        {needMfa ? (
          <div className="field">
            <label>Authenticator code</label>
            <input value={totp} onChange={(e) => setTotp(e.target.value)} inputMode="numeric" placeholder="6 digits" />
          </div>
        ) : null}
        <button className="primary" style={{ width: '100%', marginTop: 6 }} disabled={busy} aria-busy={busy || undefined}>
          {busy ? <Spinner /> : null}
          {busy ? 'Signing in...' : 'Sign in'}
        </button>
        <div className="demo-list">
          Demo accounts (synthetic):<br />
          <code>owner@merchantbloom.test</code> owner<br />
          <code>editor@merchantbloom.test</code> staff editor<br />
          <code>iso.a@merchantbloom.test</code> ISO A (read-only)<br />
          <code>iso.b@merchantbloom.test</code> ISO B (read-only)<br />
          <code>referral@merchantbloom.test</code> referral partner<br />
          Password: <code>Bloom-Demo-2026!</code>
        </div>
      </form>
    </div>
  );
}
