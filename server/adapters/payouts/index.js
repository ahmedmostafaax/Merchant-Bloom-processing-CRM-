import crypto from 'node:crypto';

/**
 * Payout provider interface.
 *
 * The CRM owns the ledger: which partner is owed what, the holds, the published pay order. A provider
 * owns the movement of money. One method:
 *
 *   release({ partnerId, partnerName, month, amountCents, idempotencyKey, payoutId })
 *     -> { provider, status, simulated, reference, released_at }
 *
 * Rules every implementation must keep:
 *  - Idempotent for the same idempotencyKey: releasing twice returns the same reference and moves
 *    money once.
 *  - Never throws for a business outcome it can describe; throw PayoutError only when the provider
 *    refused.
 *  - `simulated: true` means nothing left the building.
 *
 * Selecting one: PAYOUT_PROVIDER=simulated (the default, and the only implementation today).
 * A live provider needs an account, credentials and a signed agreement; the interface above is what
 * it has to satisfy, and `server/adapters/payouts/README.md` lists what is missing for each one.
 */

export class PayoutError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'PayoutError';
    this.details = details;
  }
}

export function getPayoutProvider(env = process.env) {
  const name = String(env.PAYOUT_PROVIDER || 'simulated').trim().toLowerCase();
  if (name === 'simulated') return simulatedProvider;
  throw new Error(`PAYOUT_PROVIDER "${name}" is not implemented. Supported: simulated. A live provider needs its own account and credentials first.`);
}

/** The default: records that a release happened, moves no money, and says so. */
export const simulatedProvider = {
  name: 'simulated',
  simulated: true,
  configured: () => true,
  async release({ month, partnerId, amountCents, idempotencyKey }) {
    // Deterministic for the key, so a retry returns the same reference instead of a second one.
    const digest = crypto.createHash('sha256').update(String(idempotencyKey)).digest('hex').slice(0, 12);
    return {
      provider: 'simulated',
      status: 'released',
      simulated: true,
      reference: `SIM-${month}-${digest}`,
      amount_cents: amountCents,
      partner_id: partnerId,
      released_at: new Date().toISOString(),
    };
  },
};

export const payoutProvider = getPayoutProvider();
