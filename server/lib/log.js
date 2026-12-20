// Structured logs: one JSON object per line, so a collector can read them without a parser for
// prose. Nothing here throws: a log line must never be the reason a request fails.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const REDACT = /pass|secret|token|cookie|authorization|otp|totp|api[-_]?key|session/i;

function threshold() {
  const configured = String(process.env.LOG_LEVEL || '').toLowerCase();
  if (LEVELS[configured]) return LEVELS[configured];
  return process.env.NODE_ENV === 'test' ? LEVELS.warn : LEVELS.info;
}

/** A path safe to write down: no query string, and no portal token or long identifier in the clear. */
export function safePath(value) {
  return String(value || '')
    .split('?')[0]
    .replace(/\/portal\/[^/]+/g, '/portal/:token')
    .replace(/\/[A-Za-z0-9_-]{24,}/g, '/:id');
}

function redact(fields) {
  const out = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (value === undefined) continue;
    out[key] = REDACT.test(key) ? '[redacted]' : value;
  }
  return out;
}

export function log(level, msg, fields = {}) {
  try {
    const name = LEVELS[level] ? level : 'info';
    if (LEVELS[name] < threshold()) return;
    const line = { ts: new Date().toISOString(), level: name, msg: String(msg), ...redact(fields) };
    process.stdout.write(`${JSON.stringify(line)}\n`);
  } catch {
    // A logger that throws is worse than a lost line.
  }
}

export const logDebug = (msg, fields) => log('debug', msg, fields);
export const logInfo = (msg, fields) => log('info', msg, fields);
export const logWarn = (msg, fields) => log('warn', msg, fields);
export const logError = (msg, fields) => log('error', msg, fields);
