import fs from 'node:fs/promises';
import path from 'node:path';
import { s3Store } from './s3.js';

/**
 * Storage interface.
 *
 *   get(key)  -> { body: string|Buffer, contentType: string, source: string } | null
 *
 * null means "nothing stored under that key", which is what the document preview already treats as
 * "preview unavailable". Implementations must never throw for a missing object.
 *
 * Selecting one: STORAGE_DRIVER=local (default) or s3. The s3 driver is inert without credentials:
 * configured() is false, get() returns null, and the app boots normally.
 */
export function getStorage(env = process.env) {
  const driver = String(env.STORAGE_DRIVER || 'local').trim().toLowerCase();
  if (driver === 'local') return localStore(env);
  if (driver === 's3') return s3Store(env);
  throw new Error(`STORAGE_DRIVER "${driver}" is not implemented. Supported: local, s3.`);
}

/** The default: the synthetic previews on disk, under DOC_ROOT. */
export function localStore(env = process.env) {
  const root = String(env.DOC_ROOT || '').trim() || path.resolve(process.cwd(), 'synthetic-documents');
  return {
    name: 'local',
    configured: () => true,
    async get(key) {
      // basename() keeps a crafted key from walking out of DOC_ROOT.
      const file = path.join(root, path.basename(String(key || '')));
      try {
        const body = await fs.readFile(file, 'utf8');
        return { body, contentType: 'text/plain', source: file };
      } catch {
        return null;
      }
    },
  };
}

export { s3Store };

export const storage = getStorage();
