'use client';

import { useState } from 'react';
import Link from 'next/link';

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

export function Stat({ label, value, hint, href }) {
  const body = (
    <div className="stat">
      <div className="label">{label}</div>
      <div className="value">{value}</div>
      {hint ? <div className="hint">{hint}</div> : null}
    </div>
  );
  // A figure an owner wants to act on is also the way to the page that acts on it.
  return href ? <Link href={href} className="stat-link">{body}</Link> : body;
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

/** A shimmering placeholder block. The shape is the point: the page keeps its layout while data loads. */
export function Skeleton({ w = '100%', h = 12, r = 6, style }) {
  return <span className="skel" style={{ width: w, height: h, borderRadius: r, ...style }} aria-hidden="true" />;
}

/** The shape of a table: a header row and N body rows with the column count the real table has. */
export function TableSkeleton({ rows = 5, cols = 4, widths }) {
  const weights = widths && widths.length === cols
    ? widths
    : Array.from({ length: cols }, (_, i) => 4 - ((i * 1.3) % 2.6));
  const cell = (key, weight, h) => (
    <span key={key} style={{ flex: `${weight} 1 0`, minWidth: 0 }}>
      <Skeleton w="100%" h={h} />
    </span>
  );
  return (
    <div className="skel-table" role="status" aria-label="Loading">
      <div className="skel-row head">{weights.map((w, i) => cell(`h-${i}`, w, 10))}</div>
      {Array.from({ length: rows }, (_, r) => (
        <div className="skel-row" key={`r-${r}`}>{weights.map((w, i) => cell(`c-${r}-${i}`, w, 12))}</div>
      ))}
    </div>
  );
}

/** The shape of a row of stat cards. */
export function CardsSkeleton({ count = 4 }) {
  return (
    <div className="grid cols-4" role="status" aria-label="Loading">
      {Array.from({ length: count }, (_, i) => (
        <div className="stat" key={i}>
          <Skeleton w="45%" h={9} />
          <div style={{ height: 10 }} />
          <Skeleton w="55%" h={20} />
          <div style={{ height: 8 }} />
          <Skeleton w="70%" h={9} />
        </div>
      ))}
    </div>
  );
}

/** The shape of a card with a title and a few lines of text. */
export function CardSkeleton({ lines = 3, title = true }) {
  return (
    <div className="card" role="status" aria-label="Loading">
      {title ? <Skeleton w="35%" h={16} /> : null}
      <div style={{ height: 14 }} />
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} style={{ marginBottom: 8 }}><Skeleton w={`${90 - i * 12}%`} h={11} /></div>
      ))}
    </div>
  );
}

/** A whole page while its first fetch is in flight: title, stat cards, then a table. */
export function PageSkeleton({ title = 'Loading', cards = 4, rows = 6, cols = 5, heading = true }) {
  return (
    <div>
      {heading ? (
        <>
          <div className="spread">
            <div style={{ width: '100%' }}>
              <Skeleton w="220px" h={22} />
              <div style={{ height: 10 }} />
              <Skeleton w="420px" h={11} />
            </div>
          </div>
          <div style={{ height: 18 }} />
        </>
      ) : null}
      {cards ? <CardsSkeleton count={cards} /> : null}
      <div style={{ height: 16 }} />
      <div className="card">
        <TableSkeleton rows={rows} cols={cols} />
      </div>
      <span className="sr-only">{title}</span>
    </div>
  );
}

/** Render a long list in pages so a 500-row table does not paint 500 rows on the first frame. */
export function useIncremental(items, pageSize = 25) {
  const [shown, setShown] = useState(pageSize);
  const list = items || [];
  return {
    visible: list.slice(0, shown),
    remaining: Math.max(list.length - shown, 0),
    showMore: () => setShown((n) => n + pageSize),
    shown: Math.min(shown, list.length),
    total: list.length,
  };
}

/** The "show more" row under a long table. */
export function ShowMore({ remaining, onClick, shown, total }) {
  if (!remaining) {
    return total > 25 ? <p className="small muted">Showing all {total} rows.</p> : null;
  }
  return (
    <p className="small muted" style={{ marginTop: 10 }}>
      Showing {shown} of {total}.{' '}
      <button type="button" onClick={onClick} style={{ marginLeft: 6 }}>Show {Math.min(remaining, 25)} more</button>
    </p>
  );
}

/** A small spinner, for a button mid-action or a modal with no shape to draw. */
export function Spinner({ size = 14 }) {
  return <span className="spin" style={{ width: size, height: size }} aria-hidden="true" />;
}

/** A button that cannot be pressed twice while its action is running. */
export function Button({ busy = false, children, className = '', disabled, ...rest }) {
  return (
    <button {...rest} className={`${className} ${busy ? 'is-busy' : ''}`.trim()} disabled={busy || disabled} aria-busy={busy || undefined}>
      {busy ? <Spinner /> : null}
      {children}
    </button>
  );
}
