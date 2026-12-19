// The HTTP side of the API transports. It knows how to authenticate, paginate, pace itself and retry;
// the provider's URL, paths and field names live in that provider's adapter, taken from its own
// published documentation. Nothing here invents an endpoint.

const DEFAULTS = {
  requests_per_second: 1,
  max_retries: 3,
  backoff_ms: 400,
  max_pages: 50,
  timeout_ms: 15000,
};

export class NotConfiguredError extends Error {
  constructor(missing) {
    super(`API transport is not configured: missing ${missing.join(', ')}`);
    this.name = 'NotConfiguredError';
    this.missing = missing;
  }
}

export class AuthError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
  }
}

export class ProviderError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
  }
}

let httpClient = null;
export function setHttpClient(fn) { httpClient = fn; }
export function resetHttpClient() { httpClient = null; }

const sleepDefault = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Remove anything that looks like a credential from text that will be stored or shown. */
export function redact(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(String(secret)).join('[redacted]');
  }
  return out;
}

export function secretValues(credential) {
  if (!credential) return [];
  if (typeof credential === 'string') return [credential];
  return Object.values(credential).filter(Boolean).map(String);
}

function buildUrl(baseUrl, path, query) {
  const url = new URL(String(path || '').replace(/^\//, ''), String(baseUrl).replace(/\/*$/, '/'));
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  }
  return url;
}

function authHeaders(adapter, credential) {
  const auth = adapter.api.auth || {};
  const headers = { ...(auth.headers || {}) };
  const value = typeof credential === 'string' ? credential : (credential?.token || credential?.api_key || Object.values(credential || {})[0]);
  if (auth.scheme === 'bearer') headers[auth.header || 'authorization'] = `${auth.prefix || 'Bearer '}${value}`;
  else if (auth.scheme === 'basic') {
    const user = credential?.username ?? credential?.user ?? '';
    const pass = credential?.password ?? '';
    headers[auth.header || 'authorization'] = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
  } else if (auth.scheme === 'header') headers[auth.header || 'authorization'] = String(value);
  return headers;
}

/**
 * One client per provider, built from the adapter's documented shape plus the stored configuration.
 * `httpClient` and `sleep` are injectable so tests never reach the network and never wait.
 */
export function createApiTransport({ adapter, config, credential, httpClient: injected, sleep = sleepDefault, missing = [] }) {
  if (missing.length) throw new NotConfiguredError(missing);
  const limits = { ...DEFAULTS, ...(adapter.api.rateLimit || {}), ...(config.rate_limit || {}) };
  const request = injected || httpClient || ((...args) => fetch(...args));
  const secrets = secretValues(credential);
  let lastAt = 0;

  async function pace() {
    const gap = 1000 / Math.max(Number(limits.requests_per_second) || 1, 0.1);
    const wait = lastAt + gap - Date.now();
    if (wait > 0) await sleep(wait);
    lastAt = Date.now();
  }

  async function once({ method = 'GET', path, query = {}, body }) {
    await pace();
    const url = buildUrl(config.base_url, path, query);
    const headers = authHeaders(adapter, credential);
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await request(url.toString(), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        timeoutMs: limits.timeout_ms,
      });
    } catch (err) {
      throw new ProviderError(redact(`Could not reach ${url.origin}: ${err.message}`, secrets), 0);
    }
    const text = await res.text().catch(() => '');
    const status = res.status;
    if (status === 401 || status === 403) {
      throw new AuthError(redact(`The provider refused the credential (HTTP ${status}). ${text.slice(0, 200)}`, secrets), status);
    }
    if (status === 429) {
      const retryAfter = Number(res.headers?.get?.('retry-after') || 0);
      const err = new ProviderError('Rate limited by the provider (HTTP 429)', status);
      err.retryAfterMs = retryAfter > 0 ? retryAfter * 1000 : Number(limits.backoff_ms);
      throw err;
    }
    if (status >= 500) throw new ProviderError(redact(`Provider error (HTTP ${status}). ${text.slice(0, 200)}`, secrets), status);
    if (status < 200 || status >= 300) throw new ProviderError(redact(`Unexpected response (HTTP ${status}). ${text.slice(0, 200)}`, secrets), status);
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new ProviderError('The provider returned something that is not JSON', status);
    }
  }

  async function request_(options) {
    let attempt = 0;
    for (;;) {
      try {
        return await once(options);
      } catch (err) {
        const retryable = err instanceof ProviderError && (err.status === 429 || err.status >= 500 || err.status === 0);
        if (!retryable || attempt >= Number(limits.max_retries)) throw err;
        await sleep(err.retryAfterMs || Number(limits.backoff_ms) * 2 ** attempt);
        attempt += 1;
      }
    }
  }

  return { request: request_, limits };
}
