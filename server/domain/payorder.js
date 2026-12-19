import { applyPct } from '../lib/money.js';

/**
 * Ordered commission tiers. Each tier is { partner_id, basis: 'GROSS' | 'BALANCE', pct }.
 * GROSS takes a share of the full amount; BALANCE takes a share of what is left after
 * the tiers above it. Whatever remains is the house share.
 *
 * 1000 with [40% of GROSS, 25% of BALANCE] -> 400 partner 1, 150 partner 2, 450 house.
 */
export function computeTiers(grossCents, tiers) {
  let remaining = Math.trunc(grossCents);
  const allocations = [];
  for (const t of tiers) {
    const base = t.basis === 'BALANCE' ? remaining : Math.trunc(grossCents);
    const cents = applyPct(base, Number(t.pct));
    allocations.push({ partner_id: t.partner_id, seq: t.seq ?? allocations.length + 1, basis: t.basis, pct: Number(t.pct), cents });
    remaining -= cents;
  }
  const houseCents = remaining;
  const partnerTotal = allocations.reduce((a, b) => a + b.cents, 0);
  return { allocations, partner_total_cents: partnerTotal, house_cents: houseCents, gross_cents: Math.trunc(grossCents) };
}

/** Sum of posted residual amounts for a month, honouring approved adjustments. */
export function sumLines(lines) {
  return lines.reduce((acc, l) => acc + Number(l.net_cents), 0);
}
