import crypto from 'node:crypto';

const EMPTY_SHA256 = crypto.createHash('sha256').update('').digest('hex');

const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');
const hmac = (key, value) => crypto.createHmac('sha256', key).update(value).digest();
const hmacHex = (key, value) => crypto.createHmac('sha256', key).update(value).digest('hex');

/**
 * An S3-compatible store (AWS S3, Cloudflare R2, Backblaze B2, MinIO) using a signed GET.
 *
 * Inert without credentials: configured() is false, get() returns null, no request is made, and the
 * app boots. That is deliberate - the pilot runs on local disk and a missing bucket must never be
 * the reason a deployment fails.
 *
 * Environment: S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, and optionally
 * S3_ENDPOINT (for a non-AWS provider; defaults to the virtual-hosted AWS endpoint).
 *
 * The signing follows AWS Signature Version 4 with the GET/empty-payload case only, which is all a
 * read-only document preview needs. Writes are not implemented on purpose: nothing in the pilot
 * uploads a file to the bucket yet.
 */
export function s3Store(env = process.env, deps = {}) {
  const bucket = String(env.S3_BUCKET || '').trim();
  const region = String(env.S3_REGION || '').trim() || 'us-east-1';
  const accessKey = String(env.S3_ACCESS_KEY_ID || '').trim();
  const secretKey = String(env.S3_SECRET_ACCESS_KEY || '').trim();
  const endpoint = String(env.S3_ENDPOINT || '').trim() || `https://${bucket}.s3.${region}.amazonaws.com`;
  const fetchImpl = deps.fetchImpl || fetch;
  const now = deps.now || (() => new Date());
  const configured = Boolean(bucket && accessKey && secretKey);

  function signGet(key) {
    const url = new URL(`${endpoint.replace(/\/+$/, '')}/${String(key).split('/').map(encodeURIComponent).join('/')}`);
    const amzDate = now().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const headers = { host: url.host, 'x-amz-content-sha256': EMPTY_SHA256, 'x-amz-date': amzDate };
    const names = Object.keys(headers).sort();
    const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join('');
    const signedHeaders = names.join(';');
    const canonicalQuery = [...url.searchParams.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    const canonicalRequest = ['GET', url.pathname || '/', canonicalQuery, canonicalHeaders, signedHeaders, EMPTY_SHA256].join('\n');
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
    const kDate = hmac(`AWS4${secretKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, 's3');
    const kSigning = hmac(kService, 'aws4_request');
    const signature = hmacHex(kSigning, stringToSign);
    return {
      url: url.toString(),
      headers: {
        ...headers,
        authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      },
    };
  }

  return {
    name: 's3',
    configured: () => configured,
    async get(key) {
      if (!configured) return null;
      const { url, headers } = signGet(key);
      const res = await fetchImpl(url, { method: 'GET', headers });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`s3 GET ${key} failed with ${res.status}`);
      const body = await res.text();
      return { body, contentType: res.headers?.get?.('content-type') || 'application/octet-stream', source: `s3://${bucket}/${key}` };
    },
  };
}
