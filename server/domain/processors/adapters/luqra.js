import { fileTransport } from '../common.js';

// Luqra runs two separate surfaces. Luqra Now (docs.now.luqra.com) is a documented ACH API with
// statements, payments, contacts, originators and webhooks. The application API at docs.luqra.com
// documents merchant application submission but publishes no base URL.
//
// Neither surface covers merchant status, deposits, chargebacks or residuals, so those say 'no'.
// Luqra Now is an organization-level payments API, not a portfolio API for watching many merchants.

export const luqra = {
  key: 'luqra',
  label: 'Luqra',
  proposalNote: 'Named in the proposal as a separate processor source. Its public APIs do not cover portfolio reporting.',
  capabilities: {
    boarding: { file: 'no', api: 'no', note: 'The application API documents POST /api/v1/applications, but publishes no base URL, so that transport stays unconfigured rather than guessed.' },
    application_status: { file: 'no', api: 'no', note: 'Not publicly documented. A MID-shaped path appears only inside a generated cURL line and is not an endpoint.' },
    settled_volume: { file: 'yes', api: 'yes', note: 'Luqra Now statements give monthly volume and fee totals per originator: GET /v1/statements/.' },
    deposits: { file: 'no', api: 'no', note: 'Not publicly documented on either surface.' },
    chargebacks: { file: 'no', api: 'no', note: 'Not publicly documented. Payments can be RETURNED, but there is no dispute resource.' },
    residual: { file: 'no', api: 'no', note: 'Not publicly documented on either surface.' },
  },
  file: fileTransport('Luqra'),
  api: {
    verified: true,
    documentation: [
      'https://docs.now.luqra.com/authentication',
      'https://docs.now.luqra.com/rate-limits',
      'https://docs.now.luqra.com/guides/statements',
      'https://docs.now.luqra.com/api/',
    ],
    environments: {
      sandbox: 'https://staging.api.now.luqra.com/v1',
      uat: 'https://uat.api.now.luqra.com/v1',
      production: 'https://api.now.luqra.com/v1',
    },
    defaultEnvironment: 'sandbox',
    auth: {
      scheme: 'bearer',
      header: 'authorization',
      prefix: 'Bearer ',
      headers: { accept: 'application/json' },
      note: 'Organization API keys are issued by a Luqra account administrator and prefixed by environment: luqra-now.org.test for sandbox, luqra-now.org.live for production. A revoked key stops working within five minutes.',
    },
    pagination: { style: 'cursor', param: 'cursor', size_param: 'limit', page_size: 20, items_path: 'data', next_path: 'meta.pagination.nextCursor' },
    rateLimit: {
      requests_per_second: 1,
      max_retries: 3,
      backoff_ms: 400,
      headers: ['x-ratelimit-limit-second', 'x-ratelimit-remaining-second', 'x-ratelimit-limit-minute', 'x-ratelimit-remaining-minute'],
      note: 'Luqra documents a sliding second and minute window shared by every key in the organization, the header names, and a 429 with code RATE_LIMITED, but not the numbers: read them from the response headers. The default here is conservative and configurable.',
    },
    feeds: {
      settled_volume: {
        method: 'GET',
        path: 'statements/',
        params: ['limit'],
        items_path: 'data',
        fields: ['totalPaymentCount', 'totalReturnCount', 'totalProcessingVolumeMinorUnits', 'totalReturnVolumeMinorUnits', 'totalDiscountFeesMinorUnits', 'totalTransactionFeesMinorUnits', 'totalReturnFeesMinorUnits', 'totalServiceFeesMinorUnits', 'pdfReady', 'csvReady'],
        note: 'Per-originator monthly totals. There is no merchant-portfolio volume endpoint on this surface.',
        source: 'https://docs.now.luqra.com/guides/statements',
      },
    },
    applicationApi: {
      documented: true,
      baseUrl: null,
      note: 'docs.luqra.com documents POST /api/v1/applications and an x-api-key header, using relative paths only. No base URL is published, so this transport is left unconfigured on purpose. The MID-shaped path in the page header is a generated cURL line, not an endpoint, and is not built against.',
      source: 'https://docs.luqra.com/',
    },
    pending: [
      'A Luqra Now organization API key from the client\'s Luqra account administrator, plus the originator ID(s) the integration acts for',
      'Which product the client is on: Luqra Now ACH, card processing through the application API, or both',
      'A base URL for the application API, which Luqra does not publish',
      'Written confirmation of entitlement to statements, and whether any reporting beyond statements exists',
      'Whether IP allowlisting is required: not publicly documented',
    ],
  },
};
