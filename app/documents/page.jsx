'use client';

import { useEffect, useState } from 'react';
import { api, stamp } from '../../lib/api';
import { Page, Err, Empty, TableSkeleton } from '../ui';

export default function DocumentsPage() {
  const [docs, setDocs] = useState(null);
  const [error, setError] = useState(null);
  const [preview, setPreview] = useState(null);

  useEffect(() => {
    api('/api/documents').then((d) => setDocs(d.documents)).catch((err) => setError(err.message));
  }, []);

  async function open(id) {
    setError(null);
    try { setPreview(await api(`/api/documents/${id}`)); } catch (err) { setError(err.message); }
  }

  return (
    <Page title="Documents" sub="The pilot stores references to synthetic files only. A partner sees the documents on its own accounts, nothing else.">
      <Err error={error} />
      <div className="card">
        {!docs ? <TableSkeleton /> : docs.length === 0 ? <Empty>No documents in your scope.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Name</th><th>Business</th><th>Type</th><th>Added</th><th></th></tr></thead>
            <tbody>
              {docs.map((d) => (
                <tr key={d.id}>
                  <td>{d.name}</td><td>{d.business_name}</td><td className="tag">{d.mime_type}</td>
                  <td className="small">{stamp(d.created_at)}</td>
                  <td><button className="small" onClick={() => open(d.id)}>Preview</button></td>
                </tr>
              ))}
            </tbody>
          </table></div>
        )}
      </div>
      {preview ? (
        <div className="card">
          <div className="spread">
            <h2>{preview.document.name}</h2>
            <button className="small" onClick={() => setPreview(null)}>Close</button>
          </div>
          <pre>{preview.preview_text}</pre>
        </div>
      ) : null}
    </Page>
  );
}
