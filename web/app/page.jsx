'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { api, usd } from '../lib/api';
import { Page, Stat, Err, Empty, TableSkeleton, PageSkeleton } from './ui';
// The Today panel fetches its own data and sits below the fold: load it as its own chunk so the first
// screen does not wait for it.
const OwnerActions = dynamic(() => import('./owner-actions'), {
  ssr: false,
  loading: () => <div className="card"><TableSkeleton rows={3} cols={4} /></div>,
});

export default function Dashboard() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [summary, setSummary] = useState(null);

  useEffect(() => {
    api('/api/dashboard').then(setData).catch(setError);
    api('/api/residuals/summary').then(setSummary).catch(() => {});
  }, []);

  if (error) return <Page title="Dashboard"><Err error={error.message} /></Page>;
  if (!data) return <Page title="Dashboard" sub="Loading the figures for your role..."><PageSkeleton title="Dashboard" cards={4} rows={5} cols={4} heading={false} /></Page>;

  return (
    <Page
      title="Dashboard"
      sub={`Signed in as ${data.role}. Every figure below is limited to what your role may see.`}
    >
      <div className="grid cols-4">
        <Stat label="Processing accounts" value={data.accounts.total} hint={`${data.accounts.unassigned} without a partner`} href="/accounts" />
        <Stat label="Open exceptions" value={data.exceptions.open_count} hint={`${usd(data.exceptions.unresolved_cents)} unresolved, not allocated`} href="/exceptions" />
        <Stat label="Imports" value={data.imports.restricted ? '—' : data.imports.total} hint={data.imports.restricted ? 'staff only' : `${data.imports.posted} posted · ${data.imports.duplicates} duplicate files refused`} href="/imports" />
        <Stat label="Holds open" value={data.holds.restricted ? '—' : data.holds.open_count} hint={data.holds.restricted ? 'staff only' : `${usd(data.holds.held_cents)} on hold`} href="/deposits" />
      </div>

      <div style={{ marginTop: 16 }}>
        <OwnerActions />
      </div>

      <div className="grid cols-2" style={{ marginTop: 16 }}>
        <div className="card">
          <h2>Residual totals by processor</h2>
          {!summary ? <TableSkeleton rows={4} cols={4} /> : summary.by_processor.length === 0 ? <Empty>No residual lines imported yet.</Empty> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Month</th><th>Processor</th><th className="num">Lines</th><th className="num">Net</th></tr></thead>
              <tbody>
                {summary.by_processor.map((r) => (
                  <tr key={`${r.month}-${r.processor}`}>
                    <td>{r.month}</td><td>{r.processor}</td>
                    <td className="num">{r.lines}</td>
                    <td className="num">{usd(r.total_cents)}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
          {summary ? (
            <p className="small muted" style={{ marginTop: 10 }}>
              Unresolved across the queue: {summary.unresolved.open_count} records, {usd(summary.unresolved.cents)} kept out of every pay order.
            </p>
          ) : null}
        </div>

        <div className="card">
          <h2>Close the month</h2>
          <ol className="small" style={{ paddingLeft: 18, margin: 0, lineHeight: 1.9 }}>
            <li>Import the processor file on <Link href="/imports">Imports</Link>.</li>
            <li>Clear or assign what landed in the <Link href="/exceptions">exception queue</Link>.</li>
            <li>Approve any <Link href="/pay-orders">correction</Link> before the order is built.</li>
            <li>Build and publish the pay order for the month.</li>
            <li>Apply deposits on <Link href="/deposits">Deposits &amp; payout</Link> and clear the holds.</li>
            <li>Release the simulated payout once.</li>
          </ol>
          <p className="small muted" style={{ marginTop: 12 }}>
            Nothing here moves real money. Payout release is simulated and idempotent.
          </p>
        </div>
      </div>
    </Page>
  );
}
