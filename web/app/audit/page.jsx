'use client';

import { useEffect, useState } from 'react';
import { api, stamp } from '../../lib/api';
import { Page, Err, Empty } from '../ui';

export default function AuditPage() {
  const [entries, setEntries] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    api('/api/audit?limit=200').then((d) => setEntries(d.entries)).catch((err) => setError(err.message));
  }, []);

  return (
    <Page title="Audit log" sub="Who changed what, when, with before and after values. Append-only.">
      <Err error={error} />
      <div className="card">
        {!entries ? <Empty>Loading...</Empty> : entries.length === 0 ? <Empty>No audit entries yet.</Empty> : (
          <table>
            <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Entity</th><th>Note</th></tr></thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id}>
                  <td className="small">{stamp(e.at)}</td>
                  <td className="small">{e.actor_email || '-'}<div className="tag">{e.actor_role}</div></td>
                  <td className="mono small">{e.action}</td>
                  <td className="small">{e.entity_type || ''}</td>
                  <td className="small">{e.note || ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </Page>
  );
}
