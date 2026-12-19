// Shared pieces for the three adapters. Nothing in here names a provider endpoint, a header or a URL:
// those are unknown until the client hands over that provider's documentation, and a plausible-looking
// invented one is worse than an honest gap.

/** The five things every one of these providers has to hand over before an API transport can run. */
export function apiAsks(providerLabel) {
  return [
    `API documentation from ${providerLabel}: base URL, authentication scheme, endpoint paths, field names`,
    `Sandbox or test credentials from ${providerLabel}, with the sandbox base URL`,
    `Written confirmation from ${providerLabel} that the client is entitled to each feed (boarding, status, settled volume, deposits, chargebacks, residuals)`,
    `IP allowlisting details from ${providerLabel}, if the API requires it`,
    `Sandbox availability window from ${providerLabel}, so the mapping can be tested before production`,
  ];
}

/**
 * The API transport every adapter ships with today: a shape, no values. `verified: false` is what stops
 * a capability being claimed and what makes the transport report "not configured" until the values
 * above arrive.
 */
export function unverifiedApi(providerLabel, notes = {}) {
  return {
    verified: false,
    baseUrl: null,
    auth: {
      scheme: null,
      header: null,
      note: `The authentication scheme and header name come from ${providerLabel}'s documentation. Until then the transport sends the credential exactly as the configuration names it.`,
    },
    pagination: null,
    rateLimit: null,
    endpoints: {},
    fieldMap: {},
    pending: apiAsks(providerLabel),
    ...notes,
  };
}

/**
 * The file transport, which is real today: a CSV goes through the existing import pipeline, which
 * already accepts the two layouts in seeds/ and dedupes on provider plus line id.
 */
export function fileTransport(providerLabel) {
  return {
    layouts: ['A', 'B'],
    dataTypes: ['residual'],
    note: `${providerLabel} rows are imported as a CSV through the existing pipeline: layout A (processor, mid, month, line_id, net_usd) or layout B (provider, account, period, reference, net_cents). Re-importing the same file adds nothing.`,
    providerSpecificHeaders: `If ${providerLabel}'s export uses different column names, add them as aliases when a real sample file arrives; the pipeline rejects a file it cannot map rather than guessing.`,
  };
}
