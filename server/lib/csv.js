import { HttpError } from '../http.js';

// Minimal, strict CSV reader: RFC4180 quoting, CRLF, BOM, blank-line skipping.
// Returns { header: string[], rows: Array<Record<string,string>>, rowNumbers: number[] }
// Bad input is the caller's mistake, so it raises 400 rather than a 500.

export function parseCsv(text) {
  if (typeof text !== 'string') throw new HttpError(400, 'CSV text is required');
  let s = text.replace(/^\uFEFF/, '');
  const records = [];
  let field = '';
  let record = [];
  let inQuotes = false;
  let i = 0;
  let sawAny = false;

  const pushField = () => { record.push(field); field = ''; };
  const pushRecord = () => {
    pushField();
    if (record.some((c) => c.trim() !== '')) records.push(record);
    record = [];
  };

  while (i < s.length) {
    const ch = s[i];
    sawAny = true;
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i += 1; continue;
      }
      field += ch; i += 1; continue;
    }
    if (ch === '"') { inQuotes = true; i += 1; continue; }
    if (ch === ',') { pushField(); i += 1; continue; }
    if (ch === '\r') { i += 1; continue; }
    if (ch === '\n') { pushRecord(); i += 1; continue; }
    field += ch; i += 1;
  }
  if (field !== '' || record.length) pushRecord();
  if (inQuotes) throw new HttpError(400, 'The CSV has an unterminated quoted field');
  if (!sawAny || records.length === 0) throw new HttpError(400, 'The CSV is empty');

  const header = records[0].map((h) => h.trim());
  const rows = [];
  const rowNumbers = [];
  for (let r = 1; r < records.length; r += 1) {
    const rec = records[r];
    const obj = {};
    header.forEach((h, idx) => { obj[h] = (rec[idx] ?? '').trim(); });
    rows.push(obj);
    rowNumbers.push(r + 1);
  }
  return { header, rows, rowNumbers };
}

/**
 * One CSV cell, safe to open in a spreadsheet. A cell that starts with = + - @ or a tab is prefixed
 * with a quote so Excel and Sheets show text instead of running it. Plain numbers are left alone so
 * money columns stay numeric.
 */
export function csvCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  const plainNumber = /^-?\d+(\.\d+)?$/.test(s);
  if (!plainNumber && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvRow(values) {
  return values.map(csvCell).join(',');
}

export function requireColumns(parsed, required) {
  const missing = required.filter((c) => !parsed.header.includes(c));
  if (missing.length) throw new HttpError(400, `Missing required column(s): ${missing.join(', ')}`);
}
