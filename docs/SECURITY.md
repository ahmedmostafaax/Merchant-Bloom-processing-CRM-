# Security, keys and handing the system over

## Access model

| role | can do | cannot do |
|---|---|---|
| OWNER | everything: users, partners, assignments, corrections, pay orders, holds, payout release | - |
| EDITOR | merchants, leads, imports, apply deposits, resolve exceptions | manage users, approve corrections, publish pay orders, verify holds, release payouts |
| ISO | read its own portfolio, its residual lines, its documents, its payouts | write anything, see another partner, export raw data of others, read the audit log |
| REFERRAL | read a narrow view of its own accounts and its own payouts | processor/MID, documents, raw export, audit |

Scoping lives in one file (`server/rbac.js`) and every data surface uses it: list, search, direct URL,
API, CSV export, document preview. A reassigned account leaves the previous partner's portfolio the
moment the new term starts.

## Secrets

| secret | where | rotation |
|---|---|---|
| `SESSION_SECRET` | Render env | rotate to sign every session out at once; users simply sign in again |
| `DATABASE_URL` | Render env | rotate the role's password in Neon, update the env var, redeploy |
| user passwords | `users.password_hash` (scrypt) | owner resets from Users & access; reset also kills open sessions |
| TOTP secrets | `users.mfa_secret` | re-enrol from the account menu; the owner account cannot turn MFA back off |

Never commit `.env`. The repository contains only `.env.example`, and `.env` is in `.gitignore`.

### Generating the three secrets

Production refuses to boot unless `SESSION_SECRET` and `VAULT_KEY` are present and well formed, so
generate them before the first deploy and store them in the password manager.

```bash
# SESSION_SECRET - 48 random bytes, base64. Must be at least 32 bytes of entropy.
openssl rand -base64 48

# SIGNATURE_WEBHOOK_SECRET - 32 random bytes, hex. Give the same value to the signature provider.
openssl rand -hex 32

# VAULT_KEY - base64 of exactly 32 raw bytes (AES-256). Any other length is refused at boot.
openssl rand -base64 32
```

Paste each into the host's environment (Render > Environment), never into a file in the repository.

### Rotating

- **SESSION_SECRET**: replace the value and redeploy. Every session is signed out at once; people sign
  in again with the same password. Rotate after anyone with server access leaves, and on a schedule you
  agree with the client (every 90 days is a reasonable default for the pilot).
- **SIGNATURE_WEBHOOK_SECRET**: issue the new value in the provider's portal and in the environment in
  the same window. Callbacks signed with the old secret fail with 401 until the provider is updated, so
  do it when no envelope is in flight, or accept a short gap.
- **VAULT_KEY**: this one cannot be swapped blindly. It decrypts every stored identity, tax and bank
  file. Rotating it means decrypting with the old key and re-encrypting with the new one in one pass
  (`scripts/rotate-vault-key.js`, written for that job), then redeploying with the new key. Until that
  pass runs, the old key must stay in the environment. Keep the previous key in the password manager
  until a restore from a pre-rotation backup is no longer possible.
- Every rotation is a change worth recording in the handoff notes with the date and who did it.

`tests/secrets.test.js` fails the build if a tracked file ever contains a value shaped like a generated
secret, and it asserts `.env` is ignored and `.env.example` ships the three keys empty.

## MFA and revocation

- Every user can enrol TOTP; the owner account is required to keep it once enabled.
- Revoking a user bumps `session_epoch`: their cookie stops working on the next request, not on the
  next sign-in.
- Sign-in attempts are recorded (`login_attempts`) and shown to the owner; ten failures in fifteen
  minutes block that email for fifteen minutes.

## Audit

`audit_log` is append-only and records actor, action, entity, before/after values, IP and note for every
mutation that matters: sign-in, imports, corrections, pay order publish, deposit application, hold
verification, payout release, user changes. Keep it for the agreed retention period; it is part of the
client's record of who changed what.

## Removing developer access at handoff

1. Transfer the repository to the client's GitHub organisation (or fork it into their account) and
   remove the developer as a collaborator. Check Settings > Collaborators is empty afterwards.
2. In Render, transfer the service to the client's workspace (or create a new service under their
   account from the transferred repo), then remove the developer from the original workspace
   (Workspace > Team).
3. In Neon, transfer the project to the client's account, then rotate the database password and update
   `DATABASE_URL` in Render.
4. Rotate `SESSION_SECRET`, change every seeded demo password, and delete any API tokens, deploy hooks
   or personal access tokens issued during the build.
5. Confirm the client can deploy on their own: push a trivial commit, watch it build, and run
   `npm test` on a clean machine.
6. Hand over this folder: repository, `migrations/`, `seeds/`, `docs/`, and the latest database dump.

## Hardening pass (review findings)

These were found in an independent review and are now enforced by `tests/security.test.js`.

| Finding | Control |
|---|---|
| Weak session secret | Production refuses to boot unless `SESSION_SECRET` is 32+ bytes with real variety and is not the example value. `.env.example` ships an empty value on purpose. |
| MFA could be switched off silently | `/api/auth/mfa/start` only issues a new secret while MFA is off. Turning it off needs the current password plus a valid current code, is audit-logged, and no endpoint ever returns a code. |
| Exception detail ignored partner scoping | `GET /api/exceptions/:id` is scoped like the list: another partner's exception is a 404. |
| Lockout could be used against the owner | Failed attempts are counted per account and per network, but only a *wrong* password is ever refused: a correct password plus a valid code always signs in and resets the counter. 30 misses from one address stops that address. |
| A paid month could still be rewritten | The month lock now also blocks back-dated assignment changes, pay-order rebuilds and republishing into a month that already paid out. |
| Spreadsheet formula injection in exports | Every exported cell starting with `=`, `+`, `-`, `@` or a tab is prefixed with a quote, so a merchant called `=1+1` is text. Plain numbers stay numeric. |
| Signature webhook failed open | The callback refuses to run at all unless `SIGNATURE_WEBHOOK_SECRET` is set, and compares the header in constant time. Nothing can be marked signed from an unauthenticated call. |
| Logout only cleared the cookie | Signing out bumps the user's session epoch, so the token stops working everywhere. |
| Database errors reached the client | Malformed ids, missing columns, broken CSV, negative amounts and non-month values are 400s; Postgres error text is mapped and never echoed. A 500 says only "Server error". |
| Missing response headers | CSP, HSTS (production), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`. |
| Partners could read the firm's internals | The partner directory and processor sources are staff only; the dashboard's import, correction and hold counters and the unresolved total are restricted or scoped for partner roles. |
| Public lead form had no limit | Five submissions per link and address per ten minutes, then 429. |
| Replayed authenticator code | The counter of the accepted code is stored; the same code inside its window is refused. |
| Overpaid month was kept quietly | Applying deposits beyond the month total raises an `OVERPAYMENT` hold for the excess instead of accepting it. |

Known limits, stated rather than hidden:

- The CSP allows inline script and style because Next.js hydration uses an inline bootstrap. Moving to a nonce needs a custom Next header pipeline and is out of scope for the pilot.
- The per-address and portal limiters are in memory in one process: they reset on restart and do not span instances. One Render instance is the pilot's shape.
- Locking a month is enforced in the application. Someone with direct database access can still write to a closed month.
- Files are stored on the instance disk (`DOC_ROOT`), so they do not survive a redeploy on the free plan.

## Second review round

The independent reviewer re-tested the first round and confirmed every finding closed, then found
edges. These are the fixes, each covered by `tests/security2.test.js`.

| Finding | Control |
|---|---|
| N-1 the secret guard only covered one start script | The configuration check runs when `server/app.js` is imported, so `npm start`, `npm run dev` and any harness inherit it. Production with the example secret refuses to boot from either entry point. |
| N-2 / M-1 rate limiters keyed on a spoofable address | `trust proxy` only honours the platform's own proxy ranges, and the limiters and the recorded client address use the socket peer, never a header. Login has a global budget across all buckets (200 misses per 15 minutes) so rotating `X-Forwarded-For` cannot mint fresh allowance. The lead form has three buckets: link+address, link, and server-wide. |
| M-9 CSRF | Every state-changing API call must be same-origin JSON: a cross-site form cannot send that content type (415), and a foreign `Origin`/`Referer` is refused (403). The session cookie stays `SameSite=Lax`; the origin check is the control, not the cookie flag. |
| M-5 CSP | Pages get a per-request nonce policy from `web/middleware.js` with `script-src 'self' 'nonce-...' 'strict-dynamic'` and `object-src 'none'`. Next stamps its own scripts with the nonce, which needs per-request rendering, so the root layout sets `dynamic = 'force-dynamic'`. API responses get `default-src 'none'`. `'unsafe-eval'` is added only outside production, for the dev server's chunks. |
| N-4 lost owner authenticator | An owner can clear another user's MFA (`POST /api/users/:id/mfa-reset`), which is audited and revokes that user's sessions. Break-glass for a single owner with no second owner is documented in the runbook. |
| N-6 masked 503s | Deliberate `HttpError`s keep their message; only unexpected failures say "Server error". |
| N-9 demo reset left `signature_events` | The reset truncates every table in `public` except the migration ledger, so a provider event id cannot survive and swallow a retry. |
| L-1 spoofable IP in records | The client address written to `login_attempts` and the audit log is the socket peer. |
| L-2 `/healthz` leaked database text | A failing health check returns `{ok:false}` and logs the reason server-side only. |
| L-4 short passwords | Twelve characters minimum on user creation and password reset. |
| L-5 `VAULT_KEY` unchecked | Production refuses to boot without a base64 key of exactly 32 bytes; a malformed key is refused everywhere it is set. |
| L-8 postcss advisory | `overrides.postcss` pins 8.5.35, which resolves both advisories; `npm audit` reports zero. |

### Behaviour worth knowing (documented, not changed)

- Signing out is account-wide: it bumps the user's session epoch, so every device is signed out.
- An overpayment hold is raised without a partner, so it blocks payout release for that processor's
  month until an owner verifies it. That is deliberate: money that does not match the month should be
  seen before anyone is paid, but it is an operational dependency and the runbook says so.

## Third review round

- **R-1 self-reset closed.** `POST /api/users/:id/mfa-reset` refuses the caller's own id, the same way
  revoke does. Losing the only owner's authenticator is handled by `scripts/mfa-reset.js` on the server,
  which is what the runbook says.
- **R-2 real client address.** The socket peer is only the client when it is not one of our proxies.
  Behind a proxy the left-most untrusted hop in `X-Forwarded-For` is used, so per-client limits are per
  client and `login_attempts.ip` is the real address. `TRUSTED_PROXIES` overrides the default private
  ranges. The global login budget remains the control that stops a spray across many addresses.
- **R-4 configured origin.** When `PUBLIC_ORIGIN` is set, the cross-origin check compares protocol and
  host against it instead of the request's `Host` header.
- **R-5 strict origin parsing.** A source with userinfo (`http://good@evil.test`) is refused.

## Decision: reversals post without owner approval

A negative line that carries a reason (a chargeback, a fee reversal, a processor correction) is applied
to the month straight away and shows on the pay order line as an adjustment with its reason. A positive
revision does not: it goes through the correction approval path and waits for an owner.

This is deliberate for a one- or two-person book. A reversal is money the processor already took, so
holding it does not protect anyone; it only makes the book disagree with the bank for as long as the
approval takes. A positive revision is money someone is asking to add, and that is the direction where a
mistake pays a partner too much.

**Condition to revisit:** once the book has more than one editor, reversals go through the correction
approval path too. The reason is not that reversals become riskier, but that a second editor makes the
audit trail of who removed money the thing that matters, and approval is how that trail is written.
Recorded here and in `docs/RUNBOOK.md`; no code change accompanies it.
