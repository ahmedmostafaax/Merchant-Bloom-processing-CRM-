# Deployment (Render + managed Postgres)

The pilot runs as one Render **web service** (Next.js and the Express API in the same process) plus a
managed Postgres. Nothing else is required.

## 1. Database

Neon free tier is enough for the pilot (no card, ~0.5 GB, suspends when idle):

1. Create a project, region close to the users (for US merchants: `aws-us-east-1`).
2. Copy the pooled connection string (`...?sslmode=require`).

Render's own free Postgres also works but expires after 30 days, which is why Neon is the default here.

## 2. Web service

- New > Web Service > connect the repository.
- Runtime: Node. Build command: `npm install && npm run build`. Start command: `npm start`.
- Health check path: `/healthz`.
- Instance type: free.

Environment variables:

| name | value |
|---|---|
| `DATABASE_URL` | the Neon connection string |
| `SESSION_SECRET` | 32+ random characters (`openssl rand -base64 32`) |
| `NODE_ENV` | `production` |
| `DOC_ROOT` | `./synthetic-documents` |
| `SEED_PASSWORD` | **required by the seed**: the demo password you choose, 12+ characters, no default |
| `SEED_ALLOW_IN_PRODUCTION` | `true` only while seeding the synthetic demo on a production database |
| `PGSSL_CA_BASE64` | only if the database provider signs with its own authority: base64 of its PEM certificate |

## 3. First deploy

The start command runs the app only. Apply the schema and seed the synthetic demo once, from the
Render shell (Dashboard > service > Shell):

```bash
npm run migrate
SEED_ALLOW_IN_PRODUCTION=true SEED_PASSWORD='choose-one-here' npm run seed -- --reset   # fresh database only
```

After that, redeploys are just a push. `npm run migrate` is idempotent and safe to run on every deploy
if you add it to the build command.

## 4. Cold starts

The free instance sleeps after 15 minutes idle; the first request can take 30-60 seconds. Open the demo
a couple of minutes before showing it to anyone.

## 5. Moving to the client's own account

1. Transfer or fork the repository to the client's GitHub organisation.
2. Create a Render service (or transfer the existing one) under their account and set the same env vars.
3. Run `npm run migrate` against the new database, then restore a backup if real data is involved
   (see `BACKUP-RESTORE.md`).
4. Change the seeded demo passwords, rotate `SESSION_SECRET` and the database credentials.
