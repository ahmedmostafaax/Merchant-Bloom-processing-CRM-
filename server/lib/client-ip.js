// Working out the real client address behind a platform proxy.
//
// The socket peer is only the caller when nothing sits in front of us. Behind Render (or any reverse
// proxy) the peer is the proxy, and the real client is the left-most address in X-Forwarded-For that
// is not itself one of our proxies. A header from a caller that is *not* a trusted proxy is ignored.

const DEFAULT_PROXIES = ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '::1/128'];

export function trustedProxies(env = process.env) {
  const raw = String(env.TRUSTED_PROXIES || '').trim();
  if (!raw) return DEFAULT_PROXIES;
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

function normalise(ip) {
  const v = String(ip || '').trim();
  if (!v) return '';
  return v.replace(/^::ffff:/i, '');
}

function v4ToInt(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out = (out << 8) + n;
  }
  return out >>> 0;
}

export function isTrustedProxy(ip, ranges = trustedProxies()) {
  const candidate = normalise(ip);
  if (!candidate) return false;
  for (const range of ranges) {
    const [base, bitsRaw] = String(range).split('/');
    const baseIp = normalise(base);
    if (baseIp.includes(':')) {
      // IPv6 ranges are compared exactly; the platform's IPv6 hop is a single address.
      if (candidate.toLowerCase() === baseIp.toLowerCase()) return true;
      continue;
    }
    const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
    const a = v4ToInt(candidate);
    const b = v4ToInt(baseIp);
    if (a === null || b === null) continue;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if ((a & mask) === (b & mask)) return true;
  }
  return false;
}

/**
 * The address we record and rate-limit on.
 * `socketIp` is the peer that connected to us; `xff` is the raw X-Forwarded-For header, if any.
 */
export function resolveClientIp(socketIp, xff, ranges = trustedProxies()) {
  const peer = normalise(socketIp) || 'unknown';
  const chain = String(xff || '')
    .split(',')
    .map((s) => normalise(s))
    .filter(Boolean);
  if (!chain.length) return peer;
  // A caller that is not one of our proxies cannot speak for anybody else.
  if (!isTrustedProxy(peer, ranges)) return peer;
  const hops = [...chain, peer];
  for (let i = hops.length - 1; i >= 0; i -= 1) {
    if (!isTrustedProxy(hops[i], ranges)) return hops[i];
  }
  return peer;
}
