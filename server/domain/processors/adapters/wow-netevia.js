import { fileTransport } from '../common.js';

// WOW is a partner brand; the documented API behind it is Netevia's HQ API (hq.docs.netevia.com).
// REST covers boarding and status. Everything financial is a daily SFTP export, so the API column says
// 'no' for those feeds rather than pretending a JSON endpoint exists.
//
// Known gap: Netevia publishes only a staging host. The production base URL is not documented anywhere
// in its portal, so it must come from configuration and the transport says it is missing until then.

export const wowNetevia = {
  key: 'wow_netevia',
  label: 'WOW / Netevia',
  proposalNote: 'Named in the proposal as a separate processor source. WOW is a brand: the documented API is Netevia HQ.',
  capabilities: {
    boarding: { file: 'no', api: 'yes', note: 'Documented: POST /api/v2/merchant/submit (V2, atomic submission to TSYS).' },
    application_status: { file: 'no', api: 'yes', note: 'Documented: GET /api/v1/merchant/status?id=, /status2, and merchant search.' },
    settled_volume: { file: 'yes', api: 'no', note: 'Daily SFTP file /download/YYYYMMDD/Transactions (XML). No REST endpoint exists.' },
    deposits: { file: 'yes', api: 'no', note: 'Daily SFTP files /download/YYYYMMDD/ACH and /ReserveFunding. No REST endpoint exists.' },
    chargebacks: { file: 'yes', api: 'no', note: 'Daily SFTP file /download/YYYYMMDD/Chargeback (XML). No REST chargeback endpoint was found in the API index.' },
    residual: { file: 'no', api: 'no', note: 'Not publicly documented at all: no residual or commission report exists in the published API or exports.' },
  },
  file: {
    ...fileTransport('WOW / Netevia'),
    dataTypes: ['settled_volume', 'deposits', 'chargebacks'],
    sftp: {
      documented: true,
      files: {
        settled_volume: '/download/YYYYMMDD/Transactions',
        deposits: '/download/YYYYMMDD/ACH',
        reserve_funding: '/download/YYYYMMDD/ReserveFunding',
        chargebacks: '/download/YYYYMMDD/Chargeback',
      },
      note: 'Netevia delivers these as XML (or JSON for ReserveFunding) over SFTP, usually once a day. The same /download paths also appear as GET endpoints with Basic auth, so ask Netevia whether an HTTP pull is exposed before building either.',
      source: 'https://hq.docs.netevia.com/reference/exportdata',
      required_config: ['sftp_host', 'sftp_username', 'sftp_password or key', 'remote directory', 'which file types the client is entitled to'],
      field_maps: {
        settled_volume: { mid: 'InternalId', batch_reference: 'BatchId', settlement_date: 'BatchDate', gross: 'SalesAmount', refunds: 'RefundAmount', net: 'NetDepositAmount', count: 'TransactionsCount' },
        deposits: { reference: 'ReferenceNumber', amount: 'Amount', date: 'AchPeriod', trans_type: 'DepositType' },
        chargebacks: { case_number: 'CaseNumber', amount: 'CaseAmount', reason_code: 'ReasonCode', received_at: 'DateTransaction' },
      },
      amount_units: { settled_volume: 'cents', deposits: 'cents', chargebacks: 'cents' },
      mapping_note: 'These are the field names the documented exports use. The batch record does not name a MID, so a Transactions row without one is rejected with that reason rather than guessed; confirm the merchant key with Netevia.',
    },
  },
  api: {
    verified: true,
    documentation: [
      'https://hq.docs.netevia.com/reference/boardingv2_submittsys',
      'https://hq.docs.netevia.com/reference/boarding_getstatus',
      'https://hq.docs.netevia.com/reference/search_searchmerchants',
      'https://hq.docs.netevia.com/reference/exportdata',
    ],
    environments: { staging: 'https://hq.staging.netevia.dev' },
    defaultEnvironment: 'staging',
    productionBaseUrlDocumented: false,
    auth: {
      scheme: 'basic',
      header: 'authorization',
      prefix: 'Basic ',
      headers: { accept: 'application/json' },
      note: 'HTTP Basic, base64 of username:password. Netevia does not publish how the API user is issued, so the credentials come from the client.',
    },
    pagination: { style: 'page', param: 'pageNumber', size_param: 'pageSize', page_size: 50 },
    rateLimit: {
      requests_per_second: 1,
      max_retries: 3,
      backoff_ms: 400,
      note: 'Netevia publishes no rate-limit page and no numbers. The default is conservative and configurable.',
    },
    feeds: {
      boarding: {
        method: 'POST',
        path: 'api/v2/merchant/submit',
        body: {},
        items_path: null,
        fields: ['success', 'validationErrors'],
        note: 'V2 returns ApiResult1: success plus validationErrors. V1 returned status and requestId.',
        source: 'https://hq.docs.netevia.com/reference/boardingv2_submittsys',
        also: ['POST api/v2/merchant/create (draft)'],
      },
      application_status: {
        method: 'GET',
        path: 'api/v1/merchant/status',
        params: ['id'],
        items_path: null,
        fields: ['data.status', 'data.statusDate', 'data.comment', 'data.mid', 'status', 'error', 'warning', 'requestId'],
        source: 'https://hq.docs.netevia.com/reference/boarding_getstatus',
        also: ['GET api/v1/merchant/status2?id=', 'GET api/v1/merchants/tsys-direct/search'],
      },
    },
    pending: [
      'The production base URL: Netevia publishes only https://hq.staging.netevia.dev, so production must be supplied before any live call',
      'Basic-auth username and password for the HQ API (no issuance flow is documented)',
      'Role options on that API user for the guarded features (ISO manual adjustments, reserve funding, existing-merchant review)',
      'SFTP host, credentials, directory layout and entitlement per file type',
      'Written confirmation of entitlement to boarding and status, and of which entity (Netevia or WOW) issues the credentials',
      'Whether IP allowlisting is required: not publicly documented',
    ],
  },
};
