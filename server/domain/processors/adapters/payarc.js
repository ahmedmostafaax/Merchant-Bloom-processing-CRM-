import { fileTransport } from '../common.js';

// PayArc is the one provider whose public documentation covers all six data types over REST.
// Every path, method, parameter and field name below is taken from docs.payarc.net; the source page is
// cited on each feed. Nothing here was inferred from a pattern.
//
// Known gaps, recorded rather than filled: the rate-limit numbers are unrendered {{...}} placeholders in
// PayArc's own page, so no number is hard-coded; IP allowlisting is not documented at all.

const SOURCE = 'https://docs.payarc.net/';

export const payarc = {
  key: 'payarc',
  label: 'PayArc',
  proposalNote: 'Named in the proposal as a separate processor source: a connection or account does not prove entitlement to any feed.',
  capabilities: {
    boarding: { file: 'no', api: 'yes', note: 'Documented: POST /v1/agent-hub/apply/add-lead and POST /v1/agent-hub/submit-application/{merchantCode}.' },
    application_status: { file: 'no', api: 'yes', note: 'Documented: POST /v1/agent-hub/apply/lead-status, and GET /v1/account/my-account/{id}/.' },
    settled_volume: { file: 'yes', api: 'yes', note: 'Documented: GET /v1/agent/batch/reports, with per-batch detail at /details/{mid}.' },
    deposits: { file: 'no', api: 'yes', note: 'Documented: GET /v1/deposit/summary, nested as data.rows_data[<date>].row_data[].' },
    chargebacks: { file: 'yes', api: 'yes', note: 'Documented: GET /v1/cases. Column names come from the selected_columns example, so they are marked medium confidence.' },
    residual: { file: 'yes', api: 'yes', note: 'Documented: GET /v1/residual_table_summaries and /v1/residual-details. from_date and to_date are required.' },
  },
  file: fileTransport('PayArc'),
  api: {
    verified: true,
    documentation: [
      'https://docs.payarc.net/docs/api-authentication',
      'https://docs.payarc.net/docs/faq',
      'https://docs.payarc.net/reference/lead-status',
      'https://docs.payarc.net/reference/export-deposits',
      'https://docs.payarc.net/reference/export-disputes',
      'https://docs.payarc.net/reference/residual-table-summaries',
    ],
    environments: {
      sandbox: 'https://testapi.payarc.net/v1',
      production: 'https://api.payarc.net/v1',
    },
    defaultEnvironment: 'sandbox',
    auth: {
      scheme: 'bearer',
      header: 'authorization',
      prefix: 'Bearer ',
      headers: { accept: 'application/json' },
      note: 'Bearer token in the Authorization header. Accept: application/json is required on every call. Keys are environment-specific: a production key will not work in sandbox.',
    },
    pagination: { style: 'page', param: 'page', size_param: 'limit', page_size: 25 },
    rateLimit: {
      requests_per_second: 1,
      max_retries: 3,
      backoff_ms: 400,
      note: 'PayArc documents the mechanism (a window per endpoint with X-RateLimit-Limit and X-RateLimit-Remaining headers) but its page shows {{rate-limit-expires}} and {{rate-limit-attempts}} placeholders instead of numbers. No number is hard-coded here: the default is deliberately conservative and configurable, and the headers are what a real limit should be read from.',
    },
    feeds: {
      boarding: {
        method: 'POST',
        path: 'agent-hub/apply/add-lead',
        body: {},
        body_from_params: [],
        items_path: null,
        fields: [],
        note: 'The page documents the request parameters (sales percentages and the like, many defaultable per agent) and the submit path; it does not publish a response field list, so none is claimed.',
        source: 'https://docs.payarc.net/reference/add-traditional-lead',
        also: ['POST agent-hub/submit-application/{merchantCode}'],
      },
      application_status: {
        method: 'POST',
        path: 'agent-hub/apply/lead-status',
        body: {},
        body_from_params: ['MerchantCode'],
        items_path: null,
        fields: ['MerchantCode', 'Status', 'StatusDescription', 'LeadCode', 'LeadStatus', 'LeadModule', 'AccountCode', 'AccountMID', 'AccountStatus'],
        source: 'https://docs.payarc.net/reference/lead-status',
        also: ['GET account/my-account/{id}/'],
      },
      settled_volume: {
        method: 'GET',
        path: 'agent/batch/reports',
        params: ['from_date', 'to_date'],
        items_path: null,
        fields: ['Merchant_Account_Number', 'Settlement_Date', 'ad_total_sale', 'ad_total_refunds', 'ad_net_amt', 'rj_total_sale', 'rj_total_refunds', 'rj_net_amt', 'Transactions', 'Batch_Reference_Number', 'dba_name', 'account_type'],
        field_map: { mid: 'Merchant_Account_Number', batch_reference: 'Batch_Reference_Number', settlement_date: 'Settlement_Date', gross: 'ad_total_sale', refunds: 'ad_total_refunds', net: 'ad_net_amt', count: 'Transactions' },
        amount_unit: 'dollars',
        amount_note: 'PayArc does not state the unit for batch-report amounts. Dollars is the default and is configurable; confirm it against the sandbox before a live month.',
        note: 'PayArc\'s page shows from_date and to_date inside a JSON body on a GET request. That is unusual; confirm it against the sandbox before relying on it.',
        source: 'https://docs.payarc.net/reference/get-agent-batch-reports',
      },
      deposits: {
        method: 'GET',
        path: 'deposit/summary',
        params: ['from_date', 'to_date'],
        items_path: 'data.rows_data',
        flatten: 'row_data',
        fields: ['processing_date', 'transaction_volume', 'amount', 'release_amount', 'transaction_count', 'batch_reference_number', 'batch_flag', 'transType', 'description', 'record_type', 'effective_date', 'line_item', 'deposit_amount'],
        field_map: { reference: 'batch_reference_number', amount: 'amount', date: 'processing_date', trans_type: 'transType' },
        amount_unit: 'cents',
        amount_note: 'The deposit summary does not state a unit; the batch-detail page documents amount as cents, so cents is the default and is configurable.',
        source: 'https://docs.payarc.net/reference/export-deposits',
      },
      chargebacks: {
        method: 'GET',
        path: 'cases',
        params: ['report_date[gte]', 'report_date[lte]'],
        items_path: 'data',
        fields: ['case_number', 'is_primary', 'transaction_date', 'case_amount', 'reason_desc', 'case_type', 'status', 'card_number', 'case_submitted', 'responded_date', 'last_updated_date', 'report_date'],
        field_map: { case_number: 'case_number', amount: 'case_amount', reason_code: 'reason_desc', received_at: 'report_date' },
        amount_unit: 'cents',
        amount_note: 'The case amount unit is not stated on the disputes page; cents is the default and is configurable.',
        note: 'The disputes export publishes no typed schema; these column names come from the selected_columns example on the page, so treat them as medium confidence until a sandbox response confirms them.',
        source: 'https://docs.payarc.net/reference/export-disputes',
      },
      residual: {
        method: 'GET',
        path: 'residual_table_summaries',
        params: ['from_date', 'to_date'],
        items_path: 'row_data',
        fields: ['boarded_date', 'dba_name', 'agent_name', 'mid', 's_am', 'txn', 'inc', 'exp'],
        note: 'from_date and to_date are required: PayArc\'s page says the server returns 500 without them. Line detail is a separate call to residual-details.',
        source: 'https://docs.payarc.net/reference/residual-table-summaries',
      },
    },
    pending: [
      'A Partner/Agent sandbox from PayArc Support (email support@payarc.com with the account type and test scope); sandbox accounts are not self-serve',
      'A Partner/Agent API bearer token for sandbox and for production: the boarding, batch, deposit and residual endpoints live in the Agent Partner Hub API, and a merchant-level token is unlikely to reach them',
      'The real rate-limit numbers, which PayArc\'s page leaves as unrendered placeholders',
      'Written confirmation of entitlement to each of the six feeds for the client\'s account',
      'Whether IP allowlisting is required: not publicly documented',
    ],
  },
};
