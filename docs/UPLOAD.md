# Uploading the source and deploying it yourself

No git tools needed. Everything below happens in the browser.

## 1. Put the code in a repository

1. On GitHub: **New repository**. Name it `merchant-bloom-crm`, choose **Private**, do not add a
   README, `.gitignore` or licence. Create it.
2. Unzip the file you were given. You get a folder with `server/`, `web/`, `migrations/`, `seeds/`,
   `tests/`, `docs/`, `synthetic-documents/` and the root files.
3. In the empty repository click **Add file > Upload files**.
4. Open the unzipped folder and drag its **contents** (not the folder itself) into the upload area.
   Dragging keeps the subfolders. If your browser flattens them, upload one top-level folder at a
   time: drag `server`, commit, then `web`, commit, and so on. Each upload can hold up to 100 files;
   this project has fewer than 100 in total, so one batch is enough.
5. Commit message: `Phase A pilot`. Commit.
6. Check the repository root shows `package.json`, `server/`, `web/` and `README.md`. If a folder is
   missing, upload it the same way.

## 2. Create the database

1. Neon (free, no card): create a project, take the **pooled** connection string
   (`postgresql://...?sslmode=require`).
2. Keep it for the next step.

## 3. Create the Render web service

1. Render dashboard: **New > Web Service**, connect the repository you just created.
2. Settings:
   - Runtime: **Node**
   - Build command: `npm install && npm run build`
   - Start command: `npm start`
   - Health check path: `/healthz`
   - Instance type: **Free**
3. Environment variables:

| key | value |
|---|---|
| `DATABASE_URL` | the Neon connection string |
| `SESSION_SECRET` | **required**: 32+ random characters with real variety (`openssl rand -base64 48`). The service refuses to boot with a short, repeated or example value |
| `NODE_ENV` | `production` |
| `VAULT_KEY` | **required in production**: base64 of exactly 32 bytes (`openssl rand -base64 32`); encrypts identity, tax and bank files. The service refuses to boot without it |
| `SIGNATURE_WEBHOOK_SECRET` | optional; the shared secret the e-signature provider must send |
| `DOC_ROOT` | `./synthetic-documents` |
| `SEED_DEMO` | `true` for the first deploy only, together with `SEED_ALLOW_IN_PRODUCTION=true` |
| `SEED_PASSWORD` | **required**: the demo password you choose, 12+ characters. There is no default |
| `SEED_ALLOW_IN_PRODUCTION` | `true` for the first deploy only; the seed refuses to run on a production database without it |

4. **Create Web Service**. The first build takes a few minutes: it installs, builds Next.js, then
   starts. The start command applies the migrations itself, and `SEED_DEMO=true` loads the synthetic
   demo the first time the database is empty. The seed has no default password: it runs only with the
   `SEED_PASSWORD` you set above, and only on a production database when
   `SEED_ALLOW_IN_PRODUCTION=true` is set as well.
5. When it is live, open the URL, sign in with `owner@merchantbloom.test` and the password above.
   Merchant and partner portal links use the same public URL (`https://<your-service>.onrender.com/portal/<token>`),
   so nothing extra has to be configured for them.
6. Now remove `SEED_DEMO`, `SEED_ALLOW_IN_PRODUCTION` and `SEED_PASSWORD` (or set the first two to
   `false`) so a later restart never re-seeds.
7. If the app refuses to start with a database certificate error, the provider signs with its own
   authority: set `PGSSL_CA_BASE64` to the base64 of its PEM certificate. Check before you deploy
   with `NODE_ENV=production DATABASE_URL='...' node scripts/check-db-tls.js`.

## 4. After that

- Every change: edit the file in GitHub's web editor, commit, Render redeploys by itself.
- The free instance sleeps when idle; the first visit can take up to a minute.
- `npm test` runs the acceptance suite locally against a Postgres you point `DATABASE_URL` at.
- Before any real use: change the demo passwords, rotate `SESSION_SECRET`, and follow
  `docs/SECURITY.md` for the handover.

## 5. If the build fails

- `next: not found` - `NODE_ENV=production` was set before the build and dev dependencies were
  skipped; `next` is a normal dependency, so this only happens if `npm install` did not run. Check
  the build command is exactly `npm install && npm run build`.
- `SESSION_SECRET must be set` - the env var is missing at runtime.
- `relation "users" does not exist` - the start command did not run the migrations; it must be
  `npm start`, which runs `node scripts/migrate.js` first.
