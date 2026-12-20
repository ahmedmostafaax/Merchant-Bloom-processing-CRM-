'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '../../lib/api';
import { Spinner } from '../ui';

// The demo account list is here so a reviewer can try each role. The password is not: it is a real
// account password like any other, it is not written into the page or the JavaScript bundle, and it
// is handed over separately.
const DEMO_ACCOUNTS = [
  ['owner@merchantbloom.test', 'owner'],
  ['editor@merchantbloom.test', 'staff editor'],
  ['iso.a@merchantbloom.test', 'ISO A (read-only)'],
  ['iso.b@merchantbloom.test', 'ISO B (read-only)'],
  ['referral@merchantbloom.test', 'referral partner'],
];

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('owner@merchantbloom.test');
  const [password, setPassword] = useState('');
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
        {error ? <div className="notice err" role="alert">{error}</div> : null}
        <div className="field">
          <label htmlFor="login-email">Email</label>
          <input id="login-email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username"
            disabled={busy} autoFocus />
        </div>
        <div className="field">
          <label htmlFor="login-password">Password</label>
          <input id="login-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password" disabled={busy} required />
        </div>
        {needMfa ? (
          <div className="field">
            <label htmlFor="login-totp">Authenticator code</label>
            <input id="login-totp" value={totp} onChange={(e) => setTotp(e.target.value)} inputMode="numeric"
              placeholder="6 digits" autoComplete="one-time-code" autoFocus />
          </div>
        ) : null}
        <button className="primary" style={{ width: '100%', marginTop: 6 }} disabled={busy} aria-busy={busy || undefined}>
          {busy ? <Spinner /> : null}
          {busy ? 'Signing in...' : 'Sign in'}
        </button>
        <div className="demo-list">
          Demo accounts (synthetic, one password each):<br />
          {DEMO_ACCOUNTS.map(([address, role]) => (
            <span key={address}><code>{address}</code> {role}<br /></span>
          ))}
        </div>
      </form>
    </div>
  );
}
