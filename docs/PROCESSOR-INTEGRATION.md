# Processor integration: PayArc, WOW / Netevia and Luqra

Three processor sources, three separate connections. The proposal says it plainly: a connection or an
account does not prove entitlement to boarding, settlement, dispute or residual data. This document says
what is wired from each provider's own public documentation, what still needs a value from the client,
and what the provider does not offer at all.

Every path, method, parameter and field name below was taken from the provider's published reference
page; the source URL is cited next to it and is also stored on the adapter and shown on the screen.

## Summary

| Data type | PayArc | WOW / Netevia | Luqra |
|---|---|---|---|
| Boarding | API, documented | API, documented | Not available (application API has no published base URL) |
| Status | API, documented | API, documented | Not documented |
| Settled volume | API, documented | SFTP file only | API: monthly statement totals only |
| Deposits | API, documented | SFTP file only | Not documented |
| Chargebacks | API, documented | SFTP file only | Not documented |
| Residuals | API, documented, and posts into the ledger | Not documented | Not documented |
| IP allowlisting | Not publicly documented | Not publicly documented | Not publicly documented |

"Documented" means the provider publishes the endpoint and we call exactly that. "Posts" means the sync
engine writes it into the ledger; today only residuals post, because the ledger's import pipeline is a
residual-line pipeline. The other documented feeds can be fetched and inspected, and the matrix on the
screen says which is which.

## PayArc

Public documentation: https://docs.payarc.net/ (readable without an account).

| Data type | Call | Fields read |
|---|---|---|
| Boarding | `POST /v1/agent-hub/apply/add-lead`, `POST /v1/agent-hub/submit-application/{merchantCode}` | The page documents request parameters, not a response field list, so none is claimed |
| Status | `POST /v1/agent-hub/apply/lead-status` with `MerchantCode`; `GET /v1/account/my-account/{id}/` | `MerchantCode`, `Status`, `StatusDescription`, `LeadCode`, `LeadStatus`, `LeadModule`, `AccountCode`, `AccountMID`, `AccountStatus` |
| Settled volume | `GET /v1/agent/batch/reports` (`from_date`, `to_date`) | `Merchant_Account_Number`, `Settlement_Date`, `ad_net_amt`, `rj_net_amt`, `Transactions`, `Batch_Reference_Number`, `dba_name`, ... |
| Deposits | `GET /v1/deposit/summary` (`from_date`, `to_date`, `limit`, `page`) | Nested `data.rows_data[<date>].row_data[]`: `processing_date`, `amount`, `release_amount`, `transType`, `batch_flag`, ... |
| Chargebacks | `GET /v1/cases` (`report_date[gte]`, `report_date[lte]`) | `case_number`, `case_amount`, `reason_desc`, `case_type`, `status`, `report_date`, ... (column names come from the page's `selected_columns` example, so medium confidence) |
| Residuals | `GET /v1/residual_table_summaries` (`from_date`, `to_date`, both required) | `mid`, `dba_name`, `txn`, `inc`, `exp`, `boarded_date`, `agent_name` |

- Base URLs: production `https://api.payarc.net/v1`, sandbox `https://testapi.payarc.net/v1`.
- Auth: bearer token in `Authorization`, `Accept: application/json` on every call. Keys are
  environment-specific.
- Pagination: `limit` and `page`, defaults 25 and 1.
- **Rate limits are not hard-coded.** PayArc documents the mechanism and the `X-RateLimit-*` headers but
  its page shows `{{rate-limit-expires}}` and `{{rate-limit-attempts}}` placeholders instead of numbers.
  The adapter uses a conservative default (1 request per second) that the owner can change, and says so
  in the code and on the screen.
- One documented oddity: the batch-reports page puts `from_date`/`to_date` inside a JSON body on a GET.
  Confirm it against the sandbox before relying on it.

**What the client must supply:** a Partner/Agent sandbox from PayArc Support (not self-serve), a
Partner/Agent bearer token for sandbox and production (the boarding, batch, deposit and residual
endpoints are in the Agent Partner Hub API, so a merchant-level token is unlikely to reach them), the
real rate-limit numbers, written confirmation of entitlement to each feed, and whether IP allowlisting
is required.

## WOW / Netevia

WOW is a brand; the documented API is Netevia HQ: https://hq.docs.netevia.com/. REST covers boarding and
status. Everything financial is a daily SFTP file, so the API column says **no** for those rather than
inventing JSON endpoints.

| Data type | Call | Fields read |
|---|---|---|
| Boarding | `POST /api/v2/merchant/submit` | `success`, `validationErrors` |
| Status | `GET /api/v1/merchant/status?id=` (also `/status2`, and merchant search) | `data.status`, `data.statusDate`, `data.comment`, `data.mid`, `requestId` |
| Settled volume | SFTP `/download/YYYYMMDD/Transactions` (XML) | `BatchId`, `BatchDate`, `NetDepositAmount`, `TransactionsCount`, `SalesAmount`, ... |
| Deposits | SFTP `/download/YYYYMMDD/ACH`, `/ReserveFunding` | `DepositType`, `Amount`, `SignedAmount`, `AchPeriod`, ... |
| Chargebacks | SFTP `/download/YYYYMMDD/Chargeback` (XML) | `CaseNumber`, `CaseType`, `ReasonCode`, `CaseAmount`, `DateResolved`, ... |
| Residuals | Nothing published | n/a |

- Staging host `https://hq.staging.netevia.dev`. **The production base URL is not published anywhere in
  Netevia's documentation**, so it is a configuration field: the transport reports it as missing rather
  than guessing from the staging host.
- Auth: HTTP Basic. Netevia does not document how the API user is issued.
- Pagination: `pageSize` and `pageNumber` on merchant search.
- Rate limits: nothing published.
- The SFTP transport is recorded as a configured transport with its own list of what it needs (host,
  username, password or key, remote directory, which file types). No SFTP client is built and no
  credentials are invented.

**What the client must supply:** the production base URL, the Basic-auth username and password, the
role options on that API user for guarded features, the SFTP host and credentials with the directory
layout, written confirmation of entitlement and of which entity (Netevia or WOW) issues the credentials,
and whether IP allowlisting is required.

## Luqra

Luqra runs two surfaces: Luqra Now (https://docs.now.luqra.com/) and a single-page application API
(https://docs.luqra.com/). Only statements are wired.

| Data type | Call | Fields read |
|---|---|---|
| Settled volume | `GET /v1/statements/` with `limit` and cursor pagination | `totalPaymentCount`, `totalReturnCount`, `totalProcessingVolumeMinorUnits`, `totalReturnVolumeMinorUnits`, `totalDiscountFeesMinorUnits`, `totalTransactionFeesMinorUnits`, `totalReturnFeesMinorUnits`, `totalServiceFeesMinorUnits`, `pdfReady`, `csvReady` |
| Boarding | Not built. `POST /api/v1/applications` is documented, but with relative paths only and **no published base URL**, so the transport stays unconfigured | n/a |
| Status, deposits, chargebacks, residuals | Not documented on either surface | n/a |

- Base URLs (Luqra Now): sandbox `https://staging.api.now.luqra.com/v1`, UAT
  `https://uat.api.now.luqra.com/v1`, production `https://api.now.luqra.com/v1`.
- Auth: bearer, keys prefixed by environment (`luqra-now.org.test`, `luqra-now.org.live`), issued by a
  Luqra account administrator.
- Pagination: cursor plus `limit` (default 20), `meta.pagination.nextCursor`.
- Rate limits: a sliding second and minute window with `X-RateLimit-*` headers; the numbers are not
  published, so they are read from the headers and the adapter's pace is configurable.
- The MID-shaped path that appears in a generated cURL line on docs.luqra.com is **not** an endpoint and
  is not built against.

**What the client must supply:** a Luqra Now organization API key and the originator IDs the integration
acts for, which product they are on, a base URL for the application API, written confirmation of what
their entitlement covers beyond statements, and whether IP allowlisting is required.

## Column mapping: any file, any header

A provider's export does not have to use our column names. Upload a file, press **Inspect columns**, and
the screen shows the headers it found with our fields beside them. Known names are preselected
(`Net Pay` for net, `Merchant #` for MID, `Stmt Month` for month, and so on); anything it does not
recognise is listed as unused rather than dropped. Save the mapping and it is reused for that provider
on the next file.

- Mappings are versioned per provider and kind (`column_mappings`). Saving again creates version N+1; an
  older version is never overwritten, and an import records the version it used (`import_batches.mapping_id`),
  so an old file can be read back exactly as it was read then.
- The mapping rewrites the file into the canonical CSV the existing importer already understands, so
  every control downstream (dedupe, corrections, exceptions, month lock) still applies.
- A mapping that cannot fill a required field is refused with the field names, not silently accepted.
- A deposit file maps to the deposit importer and lands as an **unapplied** deposit, because applying one
  is the decision that raises or clears a shortfall hold.

This is what removes the need for a sample file from each provider before the first import.

## SFTP transport (Netevia's daily files)

`server/domain/processors/sftp.js` uses `ssh2-sftp-client`; the protocol is the library's job. The
transport reads the documented dated paths under the configured directory (`/download/YYYYMMDD/Transactions`,
`ACH`, `Chargeback`, `ReserveFunding`), parses XML with `fast-xml-parser` and JSON with `JSON.parse`, and
hands each file to the same posting path as the API feeds.

- Nothing is fetched until the host, username, password or private key, and directory are configured; an
  unconfigured fetch returns the precise missing list and opens no connection.
- Each fetch is a `sync_runs` row with transport `sftp`, the files it read, how many records each had,
  how many posted and how many were rejected with a reason.
- A file that is absent for that day is reported as an error for that type; the other types still post.
- Replays are idempotent for the same reason the API feeds are: batch reference, deposit reference and
  case number are the keys.
- The Transactions export does not name a merchant MID in the batch record, so a volume row without one
  is rejected with that reason instead of being guessed at. Confirm the merchant key with Netevia.

## Where each feed posts

| Feed | Lands in | Why there |
|---|---|---|
| Residuals | `residual_lines`, through the import pipeline | The money path, unchanged: dedupe, corrections, exceptions, month lock |
| Settled volume | `settled_volume`, one row per batch | A batch is a fact about volume, not a residual line; it must not create pay |
| Deposits | `deposits`, status **unapplied** | Applying a deposit is the owner's decision and raises or clears the shortfall hold; a feed must not close a month's gap by itself |
| Chargebacks | `disputes` | The case, deadline and evidence workflow already lives there |

Every one of them refuses a month that has a released payout: the lock is checked before anything is
written, and a refused feed writes nothing at all.

## The adapter contract

`server/domain/processors/interface.js`: six data types from the proposal, `yes`/`no`/`unverified` per
transport, and an assertion that refuses to load an adapter claiming an API capability without a
documented endpoint for it. `capabilityMatrix()` is what the screen renders.

`server/domain/processors/feeds.js` turns a documented feed into a request and its response into rows:
paths, parameters, item paths, nested flattening and field names all come from the adapter, and a
configuration override wins where the client needs a different field name.

`server/domain/processors/api-transport.js` is the HTTP side: bearer, basic or header auth, page, cursor
or offset pagination, a configurable pace, bounded retries with `Retry-After` on 429, and redaction of
every credential from every message. A page that fails mid-pagination fails the run and posts nothing.

## Credentials and runs

- One `provider_configs` row per provider; the credential is encrypted with `VAULT_KEY` through the same
  securestore path the identity and tax documents use. The API never returns it.
- Test connection reports `not_configured` (with the missing list), `auth_failed` (with the HTTP status),
  `provider_error`, or `ok`.
- A credential never reaches a log line, an error message, an audit record or a response; a test stores
  one, forces an auth failure and a failed sync, and asserts it appears nowhere.
- `sync_runs` records provider, transport, data type, start and end, rows fetched/accepted/rejected, the
  rejection reason, the import batch and who triggered it, and every run writes an audit record.
- Idempotency is the pipeline's: provider plus line id, and the file's content hash. A replay adds
  nothing and is reported as duplicates.

## Switching an API transport on

1. Owner opens Processor sources, chooses the environment, and stores the credential.
2. Press **Test connection** on the feed to use. `ok` means the provider accepted the credential on that
   path.
3. Map the field names for the feed (`line_id`, `mid`, `month`, `amount`, optional `reason`). A fixed
   month can be given as `literal:2026-11`.
4. For residuals, run one sync into a sandbox month and compare it with the file for that month.
5. Only after that comparison, use it for a real month: the two shadow-close cycles the proposal
   promises.
