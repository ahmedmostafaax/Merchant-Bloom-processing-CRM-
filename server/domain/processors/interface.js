// The processor adapter contract. Everything a screen needs is data here, not prose in a document:
// the data types come from the proposal's B2 list, and each adapter must answer for every one of them
// on every transport it offers.

export const DATA_TYPES = [
  { key: 'boarding', label: 'Boarding' },
  { key: 'application_status', label: 'Status' },
  { key: 'settled_volume', label: 'Settled volume' },
  { key: 'deposits', label: 'Deposits' },
  { key: 'chargebacks', label: 'Chargebacks' },
  { key: 'residual', label: 'Residuals' },
];

export const DATA_TYPE_KEYS = DATA_TYPES.map((d) => d.key);

// yes       - works today, through a path that exists in this system
// no        - this transport cannot supply it at all
// unverified - we have not seen the provider's documentation, so we do not claim it
export const AVAILABILITY = ['yes', 'no', 'unverified'];

export const TRANSPORTS = ['file', 'api'];

// What the sync engine can post into the ledger today. Everything else can be fetched and inspected,
// but posting it is not built, so the matrix says so instead of implying a feed that half works.
export const SYNC_DATA_TYPES = ['residual'];

/** Shape check, so a new adapter cannot quietly invent a capability or an endpoint. */
export function assertAdapter(adapter) {
  const problems = [];
  if (!adapter?.key) problems.push('key is required');
  if (!adapter?.label) problems.push('label is required');
  for (const dataType of DATA_TYPE_KEYS) {
    const cap = adapter?.capabilities?.[dataType];
    if (!cap) { problems.push(`capabilities.${dataType} is missing`); continue; }
    for (const transport of TRANSPORTS) {
      if (!AVAILABILITY.includes(cap[transport])) problems.push(`capabilities.${dataType}.${transport} must be one of ${AVAILABILITY.join('/')}`);
    }
    if (cap.api === 'yes' && adapter?.api?.verified !== true) {
      problems.push(`capabilities.${dataType}.api claims yes while the API shape is unverified`);
    }
    if (cap.api === 'yes' && !adapter?.api?.feeds?.[dataType]) {
      problems.push(`capabilities.${dataType}.api claims yes without a documented endpoint`);
    }
  }
  if (adapter?.api?.verified === true) {
    const environments = adapter?.api?.environments || {};
    if (!Object.keys(environments).length) problems.push('a verified API adapter must name at least one documented base URL');
    for (const [name, url] of Object.entries(environments)) {
      if (!/^https:\/\//.test(String(url))) problems.push(`environment ${name} must be an https URL`);
    }
  }
  if (problems.length) throw new Error(`Adapter ${adapter?.key || '(unnamed)'} is not valid: ${problems.join('; ')}`);
  return adapter;
}

/** The matrix the UI renders: one row per data type, one column per transport, straight from the adapter. */
export function capabilityMatrix(adapter) {
  return DATA_TYPES.map(({ key, label }) => {
    const cap = adapter.capabilities[key];
    return {
      data_type: key,
      label,
      file: cap.file,
      api: cap.api,
      api_documented: Boolean(adapter.api.feeds?.[key]),
      syncs: SYNC_DATA_TYPES.includes(key) && cap.api === 'yes',
      note: cap.note || null,
    };
  });
}

/** What an adapter still needs before its API transport can be switched on. Data, so the UI can list it. */
export function pendingFor(adapter) {
  return [...(adapter.api.pending || [])];
}
