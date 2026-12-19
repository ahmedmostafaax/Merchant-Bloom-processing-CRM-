'use client';

import { usd } from '../lib/api';

export function Page({ title, sub, actions, children }) {
  return (
    <div>
      <div className="spread">
        <div>
          <h1 className="page-title">{title}</h1>
          {sub ? <p className="page-sub">{sub}</p> : null}
        </div>
        {actions ? <div className="row" style={{ flex: '0 0 auto' }}>{actions}</div> : null}
      </div>
      {children}
    </div>
  );
}

export function Stat({ label, value, hint }) {
  return (
    <div className="stat">
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {hint ? <div className="hint">{hint}</div> : null}
    </div>
  );
}

export function Money({ cents }) {
  return <span className="mono">{usd(cents)}</span>;
}

const TONE = {
  open: 'warn', pending: 'warn', held: 'warn', draft: 'warn', shortfall: 'warn',
  posted: 'ok', published: 'ok', active: 'ok', applied: 'ok', verified: 'ok', cleared: 'ok', resolved: 'ok',
  recovered: 'ok', 'partially recovered': 'warn', 'written off': 'grey',
  duplicate: 'grey', superseded: 'grey', waived: 'grey', invalid: 'bad', rejected: 'bad',
  ready: 'ok', merged: 'ok', accepted: 'ok', approved: 'ok', saved: 'ok',
  'above quote': 'warn', 'inside quote': 'ok', high: 'bad', normal: 'warn',
  gap: 'warn', missing: 'bad', lost: 'bad', expired: 'grey', revoked: 'bad',
  changed: 'info', unapplied: 'info',
};

export function Badge({ value }) {
  const key = String(value || '').toLowerCase();
  const tone = TONE[key] || 'grey';
  return <span className={`badge ${tone}`}>{value}</span>;
}

export function Err({ error }) {
  if (!error) return null;
  return (
    <div className="notice err">
      {error}
      {error.details && error.details.holds ? (
        <ul className="small" style={{ margin: '6px 0 0 16px' }}>
          {error.details.holds.map((h) => <li key={h.id}>{h.kind}: {h.reason}</li>)}
        </ul>
      ) : null}
    </div>
  );
}

export function Ok({ message }) {
  if (!message) return null;
  return <div className="notice ok">{message}</div>;
}

export function Empty({ children }) {
  return <div className="muted small" style={{ padding: '10px 0' }}>{children}</div>;
}
