// Exact money handling. Everything financial is an integer number of cents.
// Parsing never goes through floating point: "100.10" -> 10010.

const MONEY_RE = /^(-)?(\d+)(?:\.(\d{1,2}))?$/;

/** Parse a decimal money string ("250", "250.5", "250.50", "-3.25") into integer cents. */
export function parseMoneyToCents(input) {
  if (input === null || input === undefined) return null;
  const raw = String(input).trim().replace(/^\$/, '').replace(/,/g, '');
  if (raw === '') return null;
  const m = MONEY_RE.exec(raw);
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const whole = BigInt(m[2]);
  const frac = BigInt((m[3] || '').padEnd(2, '0') || '0');
  const cents = whole * 100n + frac;
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return sign * Number(cents);
}

/** Integer cents -> "1234.56" (no currency symbol, always two decimals). */
export function centsToDecimalString(cents) {
  const n = BigInt(Math.trunc(cents));
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const whole = abs / 100n;
  const frac = (abs % 100n).toString().padStart(2, '0');
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

/** Integer cents -> "$1,234.56" for display. */
export function formatUsd(cents) {
  const dec = centsToDecimalString(cents);
  const [w, f] = dec.split('.');
  const neg = w.startsWith('-');
  const digits = neg ? w.slice(1) : w;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}$${grouped}.${f}`;
}

/**
 * Apply a percentage to an integer-cents amount, rounding half up to the cent.
 * Percent may carry up to 4 decimals (e.g. 33.3333).
 *
 * Rounding is symmetric around zero: half a cent away from zero on a negative amount too. Truncating
 * a negative result toward zero would quietly keep a cent on every negative line (an adjustment, a
 * reversal), and a partner share that is meant to mirror the house share would not add up.
 */
export function applyPct(cents, pct) {
  const pctScaled = Math.round(Number(pct) * 10000); // percent * 10000
  const num = BigInt(Math.trunc(cents)) * BigInt(pctScaled);
  const den = 1000000n; // 100 (percent) * 10000
  const negative = num < 0n;
  const abs = negative ? -num : num;
  let q = abs / den;
  const r = abs % den;
  if (r * 2n >= den) q += 1n;
  return Number(negative ? -q : q);
}
