// The SFTP transport for processors that deliver daily files instead of a reporting API (Netevia's
// Transactions, ACH, Chargeback and ReserveFunding exports). The protocol is the ssh2-sftp-client
// library's job; this module owns configuration, the documented dated-directory layout, parsing and
// the honest missing list when the client has not supplied credentials yet.

import SftpClient from 'ssh2-sftp-client';
import { XMLParser } from 'fast-xml-parser';

export const FILE_TYPES = ['Transactions', 'ACH', 'Chargeback', 'ReserveFunding'];

// Tests inject a fake client here so nothing reaches a network.
let injectedClient = null;
export function setSftpClient(Client) { injectedClient = Client; }
export function resetSftpClient() { injectedClient = null; }

/** What is missing before an SFTP fetch can run. A list, so the screen can print it. */
export function missingSftpConfig(row, credential) {
  const sftp = row?.sftp || {};
  const missing = [];
  if (!sftp.host) missing.push('SFTP host');
  if (!sftp.username) missing.push('SFTP username');
  if (!(credential?.password || credential?.private_key)) missing.push('SFTP password or private key');
  if (!sftp.directory) missing.push('remote directory (the dated folders live under it)');
  return missing;
}

export function datedPath({ directory, date, type }) {
  const day = String(date || '').replace(/-/g, '');
  if (!/^\d{8}$/.test(day)) throw new Error(`date must be YYYY-MM-DD, got "${date}"`);
  const root = String(directory || '').replace(/\/+$/, '');
  return `${root}/download/${day}/${type}`;
}

/** A thin wrapper so tests can inject a fake client and nothing ever reaches a network. */
export function connectSftp(row, credential, { Client } = {}) {
  const ClientClass = Client || injectedClient || SftpClient;
  const sftp = row.sftp || {};
  const client = new ClientClass();
  const options = {
    host: sftp.host,
    port: Number(sftp.port || 22),
    username: sftp.username,
    readyTimeout: Number(sftp.ready_timeout_ms || 15000),
  };
  if (credential?.private_key) {
    options.privateKey = credential.private_key;
    if (credential.passphrase) options.passphrase = credential.passphrase;
  } else {
    options.password = credential?.password;
  }
  return {
    async connect() { await client.connect(options); },
    async read(path) {
      const buffer = await client.get(path);
      return Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer);
    },
    async list(dir) { return client.list(dir); },
    async end() { try { await client.end(); } catch { /* already closed */ } },
  };
}

function flattenRecord(node) {
  const out = {};
  for (const [key, value] of Object.entries(node || {})) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'object') {
      if (Array.isArray(value)) continue;
      // Attributes and nested simple values are flattened as parent_child.
      for (const [childKey, childValue] of Object.entries(value)) {
        if (childValue === null || typeof childValue === 'object') continue;
        out[`${key}_${childKey}`] = childValue;
        out[childKey] = out[childKey] === undefined ? childValue : out[childKey];
      }
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * Parse one export. XML and JSON are what Netevia documents; a CSV is handed to the column-mapping
 * pipeline instead, so this only covers the structured formats.
 */
export function parseExport(text, { format } = {}) {
  const trimmed = String(text || '').trim();
  const looksXml = trimmed.startsWith('<');
  const looksJson = trimmed.startsWith('{') || trimmed.startsWith('[');
  const kind = format || (looksXml ? 'xml' : looksJson ? 'json' : 'csv');

  if (kind === 'json') {
    const body = JSON.parse(trimmed);
    const list = Array.isArray(body) ? body : (Object.values(body).find((v) => Array.isArray(v)) || [body]);
    return { format: 'json', records: list.map((item) => flattenRecord(item)) };
  }
  if (kind === 'csv') return { format: 'csv', records: [] };

  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', textNodeName: '#text', trimValues: true });
  const tree = parser.parse(trimmed);
  // The records are the leaf objects: a node whose children are all plain values. That finds a single
  // record and a list of records the same way, whatever the provider called the element.
  const records = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    // The XML declaration arrives as a "?xml" key: that is not a record.
    const entries = Object.entries(node).filter(([key]) => !key.startsWith('?'));
    const values = entries.map(([, value]) => value);
    const hasObjectChild = values.some((value) => value && typeof value === 'object');
    if (!hasObjectChild && values.length) { records.push(flattenRecord(Object.fromEntries(entries))); return; }
    values.forEach(walk);
  };
  walk(tree);
  return { format: 'xml', records };
}

/**
 * Fetch the entitled file types for one day. Each file is returned as text plus its parsed records;
 * a type the server does not have for that day is reported, not invented.
 */
export async function fetchDatedExports({ row, credential, date, types = FILE_TYPES, Client }) {
  const missing = missingSftpConfig(row, credential);
  if (missing.length) return { status: 'not_configured', missing, files: [] };
  const client = connectSftp(row, credential, Client ? { Client } : {});
  const files = [];
  await client.connect();
  try {
    for (const type of types) {
      const path = datedPath({ directory: row.sftp.directory, date, type });
      try {
        const text = await client.read(path);
        const parsed = parseExport(text);
        files.push({ type, path, format: parsed.format, text, records: parsed.records });
      } catch (err) {
        files.push({ type, path, error: err.message });
      }
    }
  } finally {
    await client.end();
  }
  return { status: 'ok', missing: [], files };
}
