'use client';

import { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import Link from 'next/link';
import { api } from '../lib/api';

const NAV = [
  { href: '/', label: 'Dashboard' },
  { href: '/accounts', label: 'Merchants & MIDs' },
  { href: '/leads', label: 'Lead pipeline' },
  { href: '/imports', label: 'Imports' },
  { href: '/residuals', label: 'Residual lines' },
  { href: '/exceptions', label: 'Exception queue' },
  { href: '/pay-orders', label: 'Pay orders' },
  { href: '/deposits', label: 'Deposits & payout' },
  { href: '/documents', label: 'Documents' },
  { href: '/agreements', label: 'Signing & vault' },
  { href: '/processors', staffOnly: true, label: 'Processor sources' },
  { href: '/migrations', label: 'Migration' },
  { href: '/support', label: 'Support & disputes' },
  { href: '/reports', label: 'Owner dashboard' },
  { href: '/audits', staffOnly: true, label: 'Audits & automation' },
  { href: '/costs', staffOnly: true, label: 'Service cost & churn' },
  { href: '/planning', staffOnly: true, label: 'Planning & continuity' },
  { href: '/portfolio', staffOnly: true, label: 'Acquisition workspace' },
  { href: '/portals', staffOnly: true, label: 'Portal links' },
  { href: '/ops', label: 'Operations', ownerOnly: true },
  { href: '/users', label: 'Users & access', ownerOnly: true },
  { href: '/audit', label: 'Audit log', ownerOnly: true },
];

export default function Shell({ children }) {
  const [me, setMe] = useState(null);
  const [state, setState] = useState('loading');
  const [navOpen, setNavOpen] = useState(false);
  const pathname = usePathname();
  const router = useRouter();
  const isLogin = pathname === '/login';
  const isPublic = isLogin || pathname.startsWith('/portal/');

  useEffect(() => {
    if (isPublic) { setState('login'); return; }
    api('/api/auth/me')
      .then((d) => { setMe(d.user); setState('in'); })
      .catch((err) => {
        if (err.status === 401) router.replace('/login');
        else setState('error');
      });
  }, [isPublic, pathname, router]);

  // A phone menu closes on navigation: the next screen is the point of tapping a link.
  useEffect(() => { setNavOpen(false); }, [pathname]);

  async function signOut() {
    await api('/api/auth/logout', { method: 'POST' });
    router.replace('/login');
  }

  if (isPublic) return children;

  if (state === 'loading') {
    return (
      <div className="shell" aria-busy="true">
        <aside className="sidebar">
          <div className="brand">Merchant Bloom<small>Processing CRM · pilot</small></div>
          <nav>
            {Array.from({ length: 9 }, (_, i) => (
              <div key={i} style={{ padding: '9px 0' }}>
                <span className="skel" style={{ width: `${60 + ((i * 13) % 35)}%`, height: 11, borderRadius: 5 }} />
              </div>
            ))}
          </nav>
        </aside>
        <main className="main">
          <span className="skel" style={{ width: 200, height: 22, borderRadius: 6 }} />
          <div style={{ height: 18 }} />
          <div className="grid cols-4">
            {Array.from({ length: 4 }, (_, i) => (
              <div className="stat" key={i}>
                <span className="skel" style={{ width: '45%', height: 9, borderRadius: 5 }} />
                <div style={{ height: 10 }} />
                <span className="skel" style={{ width: '55%', height: 20, borderRadius: 6 }} />
              </div>
            ))}
          </div>
          <div style={{ height: 16 }} />
          <div className="card">
            <div className="skel-table">
              {[0, 1, 2, 3].map((r) => (
                <div className="skel-row" key={r}>
                  {[4, 3, 2, 2].map((w, c) => (
                    <span key={c} style={{ flex: `${w} 1 0`, minWidth: 0 }}><span className="skel" style={{ width: '100%', height: 12, borderRadius: 6 }} /></span>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </main>
      </div>
    );
  }
  if (state === 'error') {
    return <div className="login-wrap"><div className="notice err">Could not reach the server. Refresh in a moment.</div></div>;
  }

  const isOwner = me?.role === 'OWNER';
  const isStaff = isOwner || me?.role === 'EDITOR';
  return (
    <div className={`shell${navOpen ? ' nav-open' : ''}`}>
      {/* Keyboard: skip the twelve-item nav and land in the content. */}
      <a className="skip-link" href="#main">Skip to content</a>
      <header className="topbar">
        <button className="menu-btn" onClick={() => setNavOpen((open) => !open)} aria-expanded={navOpen} aria-label="Menu">
          <span className="menu-icon" aria-hidden="true">{navOpen ? '✕' : '☰'}</span>
          Menu
        </button>
        <span className="topbar-brand">Merchant Bloom</span>
        <span className="topbar-who">{me?.name || me?.email}</span>
      </header>
      <div className="nav-scrim" onClick={() => setNavOpen(false)} aria-hidden="true" />
      <aside className="sidebar" id="app-nav" aria-label="Main navigation">
        <div className="brand">
          Merchant Bloom
          <small>Processing CRM · pilot</small>
        </div>
        <nav>
          {NAV.filter((n) => (!n.ownerOnly || isOwner) && (!n.staffOnly || isStaff)).map((n) => (
            <Link
              key={n.href}
              href={n.href}
              className={pathname === n.href ? 'active' : ''}
              onClick={() => setNavOpen(false)}
            >
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="who">
          <b>{me?.name}</b>
          {me?.role}{me?.partner_id ? ' · partner scoped' : ''}
          <div style={{ marginTop: 8 }}>
            <button className="small" onClick={signOut}>Sign out</button>
            <div className="small muted" style={{ marginTop: 6 }}>Signing out ends every session for this account, on every device.</div>
          </div>
        </div>
      </aside>
      <main className="main" id="main" tabIndex={-1}>{children}</main>
    </div>
  );
}
