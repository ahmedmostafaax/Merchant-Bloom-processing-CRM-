'use client';

import { useEffect, useState } from 'react';
import { api, stamp } from '../../lib/api';
import { Page, Err, Empty, TableSkeleton, useIncremental, ShowMore } from '../ui';

export default function AuditPage() {
  const [entries, setEntries] = useState(null);
  const log = useIncremental(entries, 30);
  const [error, setError] = useState(null);

  useEffect(() => {
    api('/api/audit?limit=200').then((d) => setEntries(d.entries)).catch((err) => setError(err.message));
  }, []);

  return (
    <Page title="Audit log" sub="Who changed what, when, with before and after values. Append-only.">
      <Err error={error} />
      <div className="card">
        {!entries ? <TableSkeleton /> : entries.length === 0 ? <Empty>No audit entries yet.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Entity</th><th>Note</th></tr></thead>
            <tbody>
              {log.visible.map((e) => (
                <tr key={e.id}>
                  <td className="small">{stamp(e.at)}</td>
                  <td className="small">{e.actor_email || '-'}<div className="tag">{e.actor_role}</div></td>
                  <td className="mono small">{e.action}</td>
                  <td className="small">{e.entity_type || ''}</td>
                  <td className="small">{e.note || ''}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
          <ShowMore remaining={log.remaining} shown={log.shown} total={log.total} onClick={log.showMore} />
      </div>
    </Page>
  );
}
