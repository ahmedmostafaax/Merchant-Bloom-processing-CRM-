import fs from 'node:fs';

/**
 * What is actually running. The health endpoint reports this, so "is the fix deployed?" is a request
 * rather than a guess. The commit is whatever the platform injects (Render sets RENDER_GIT_COMMIT).
 */
function readPackage() {
  try {
    return JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  } catch {
    return { name: 'merchant-bloom-crm', version: 'unknown' };
  }
}

const pkg = readPackage();

export const BUILD = {
  service: 'merchant-bloom',
  version: pkg.version || 'unknown',
  commit: String(process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || '').trim().slice(0, 40) || 'unknown',
  started_at: new Date().toISOString(),
};
