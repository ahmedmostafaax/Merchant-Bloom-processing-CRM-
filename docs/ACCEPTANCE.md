# Acceptance walkthrough (the six synthetic files)

Each case is asserted in `tests/acceptance.test.js` and can be reproduced by hand in the UI with the
seeded demo. Order matters: 00 first, then 01..05.

| # | File | Expected | Where to see it | Test name |
|---|---|---|---|---|
| 00 | `00_accounts.csv` | MIDs import as text; ISO A and ISO B are separate read-only books | Merchants & MIDs: five accounts, MID `001` keeps its leading zeros. Sign in as `iso.a` -> one account; `iso.b` -> two. Paste another partner's account URL -> 404 | "00: MIDs import as text..." |
| 01 | `01_original.csv` | 3 valid rows, USD 250 net, ISO A earns 100 | Imports shows 3 posted; Residual lines shows 250.00; Pay orders > Build shows ISO A at 100.00 | "01: 3 valid rows..." |
| 02 | `02_reordered.csv` | 0 new rows, total unchanged | Imports marks the file `duplicate` and lists no rows; Residual lines still 250.00 | "02: a reordered duplicate file..." |
| 03 | `03_revision.csv` | Review A2; on approval 240 net and A earns 96; replay adds zero | Residual lines > Corrections shows A2 100.00 -> 90.00 pending. Owner approves; total becomes 240.00; the original row still reads 100.00 and a linked adjustment of -10.00 sits next to it. Re-import the file: 0 posted, 0 corrections | "03: correction is held..." and "03: replaying..." |
| 04 | `04_beta.csv` | 330.00 gross; B1 200 pays B 60; B4 30 is house; B2/B3/B5 held; 100.00 unresolved | Imports shows layout B, 330.00 gross, 2 posted, 3 held. Exception queue: missing assignment 50.00, zero split 40.00, unknown account 10.00. Pay order for the month has B1 at 60.00 and B4 at 0 partner / 30.00 house, and no line for B2/B3/B5 | "04: Beta file total..." |
| 05 | `05_bank.csv` | Apply D1 then D2; gap 5 -> 0; document hold stays until verified; owner releases once | Deposits & payout: expected 240.00. Apply D1 -> gap 5.00 and a shortfall hold; apply D2 -> gap 0.00, shortfall cleared. Place a document hold -> Release is refused (409). Verify the hold -> release 96.00. Release again -> same payout, no duplicate | "05: deposits reconcile..." and "A7: document hold blocks..." |

Additional checks:

- **A6 tiers**: Pay orders > split calculator, gross 1000, tier 1 40% of gross, tier 2 25% of balance
  -> 400 / 150 / 450. Also `POST /api/pay-orders/preview`.
- **Versioning**: build and publish twice for the same month; the first version becomes `superseded`
  with an `effective_to` date and keeps its lines.
- **Role isolation**: sign in as `iso.a`, try the accounts list, search, export and a document URL of
  another partner; every one is empty, scoped or 404.
- **Revocation**: Users & access > Revoke on ISO B while ISO B is signed in; the next request is a 401.

Run everything at once:

```bash
npm test
```

## Phase B and C checks

Each line is asserted in the named test file; run `npm test` to reproduce all of them.

| Area | What it proves | Test |
|---|---|---|
| B1 | agreement versions, envelope fallback, webhook secret, vault encryption and role-gated preview | `signing.test.js` |
| B2 | entitlement starts unknown, layout detection for both file shapes, migration matching creates nothing twice | `migration.test.js` |
| B3 | routing, response target, escalation, dispute deadline with timezone, terminal events | `support.test.js` |
| B4/B5 | five money states, funds due vs received, drill-down to the source row, CPA export without tax IDs, health and throttling | `reports.test.js`, `controls.test.js` |
| C1 | 0.20% of 100,000 plus 0.05 x 2,000 = 300.00 expected; 340.00 charged flags 40.00 | `audits.test.js` |
| C2 | 0.05 vs 0.03 on 10,000 = 200.00, 80% affected = 160.00 flagged; 100.00 recovered leaves 60.00 open; disputed is not income | `audits.test.js` |
| C3 | 20 quiet merchants on one live feed = 1 incident and 0 per-merchant alerts; a silent feed opens nothing | `phasec.test.js` |
| C4 | a draft is composed, approved, and cannot be sent; `/send` does not exist | `phasec.test.js` |
| C9 | the morning list is live, and hiding an item leaves the record in place | `phasec.test.js` |
| C7 | 40% to 45% on 480.00 = 24.00; accepting leaves every booked line unchanged | `planning.test.js` |
| C10 | a plan without a fallback lists its gaps; rehearsals are logged; coverage names the missing feeds | `planning.test.js` |
| C8 | 300.00 cost against 250.00 income at East = 120%; exits counted by reason and outcome | `costs.test.js` |
| C5 | 5,000.00 on 360.00 a month = 13.9 months payback, 1.16x; merge needs verification and changes nothing in the book | `portfolio.test.js` |
| C6 | a merchant link shows only its own months; a partner link submits a lead and reads nothing; revoked and expired return 410 | `portals.test.js` |

| Reversals | a negative line with a reason posts as an adjustment and reduces the month; a standalone negative is queued, not rejected | `adjustments.test.js` |
| Overpayment | a deposit above the month total raises an OVERPAYMENT hold and another partner in that month still releases | `adjustments.test.js` |

| Backup and restore | a seeded database is dumped, restored into a scratch database, and every table's row count plus a checksum of the money tables matches; retention keeps the newest backup and the minimum count | `backup.test.js` |
| Secrets | `.env` is ignored and untracked, `.env.example` ships the three secrets empty, and no tracked file contains a value shaped like a generated secret | `secrets.test.js` |
| Queue honesty A | two unreferenced reversals on one account become two separate queue entries, each with its own amount; neither disappears | `queue.test.js` |
| Queue honesty B | the unresolved figure is never negative, reversals are counted separately, and the exceptions list, the dashboard, the residual summary and the morning owner list all agree | `queue.test.js` |
| Queue honesty C | a reversal on a zero-split account does not overwrite the amount of the existing exception | `queue.test.js` |
| Queue honesty D | the reason the processor sent is returned by the residuals API and shown on the pay order line as an adjustment | `queue.test.js` |
| Portal log L-3 | anonymous visits are capped at 200 per link and pruned by age, so the table cannot grow without bound | `queue.test.js` |

| Processor integration | three adapters, a data capability matrix with no API claim, a "not configured" API transport, encrypted credentials, sync runs that replay without adding anything, and no secret in a row, an audit record, an error or a log | `processors.test.js` |

| Column mapping | a file with unknown headers is detected, mapped, saved per provider as a new version, imported through the mapping, and the import records the version it used; a replay adds nothing; a deposit file lands unapplied | `mapping.test.js` |
| SFTP transport | unconfigured returns the missing list and opens no connection; configured, it reads the dated files, posts volume, deposits and chargebacks, replays without adding anything, reports a missing file, and refuses a locked month | `sftp.test.js` |
| Feed posting | PayArc settled volume posts per batch and replays safely; deposits land unapplied; chargebacks land as disputes with the seven-day deadline; a locked month refuses the feed | `posting.test.js` |
