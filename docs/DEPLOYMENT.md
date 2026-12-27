# Nypun HRMS — Deployment Guide

## 1. Zero-setup demo (local)

```bash
npm ci
npm run demo
```

`scripts/demo.mjs` needs a local MySQL 8.0.16+ server. It uses `DATABASE_URL` (default `mysql://root:root@127.0.0.1:3306/hrms_demo`), creates that one database if it is missing (`CREATE DATABASE IF NOT EXISTS`, utf8mb4; nothing else on the server is touched), applies committed Prisma migrations, seeds a demo company, and starts Next.js on port 3000. Sign in with `admin@nypunhrms.dev / Admin@123`.

Stop with `Ctrl+C`. The data stays in the `hrms_demo` database; drop it for a factory reset (`DROP DATABASE hrms_demo;`). The Playwright suite uses its own `hrms_e2e` database, so it never wipes demo data. The demo never installs dependencies at runtime, so run `npm ci` first.

## 2. Docker Compose (self-hosted)

Create a `.env` with a random secret, then start the stack:

```bash
printf 'SESSION_SECRET=%s\nMYSQL_PASSWORD=%s\nMYSQL_ROOT_PASSWORD=%s\n' "$(openssl rand -base64 48)" "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" > .env
docker compose up --build -d
# Optional demo data for a throwaway evaluation stack only (never real data).
# The container runs with NODE_ENV=production, so the seed refuses to run
# unless ALLOW_DEMO_SEED=true is passed explicitly:
docker compose run --rm -e ALLOW_DEMO_SEED=true migrate npx prisma db seed
```

The one-shot `migrate` service runs `prisma migrate deploy` before the application starts. The app runs as a non-root user on port 3000 and exposes `/api/health` for the Docker healthcheck. MySQL 8.4 data is stored in the `mysqldata` volume; the `db` service runs with utf8mb4, UTC and `log_bin_trust_function_creators=1` (the migrations create triggers as the non-root `nupurhrms` user).

## 3. Managed Node host / Vercel

1. Create a MySQL 8.0.16+ database (MySQL / Percona Server 8.x, RDS / Aurora MySQL 3, Cloud SQL, etc.). 8.0.16 is the minimum: the integrity model relies on enforced CHECK constraints, functional (expression) indexes for the partial-unique business rules, `SELECT ... FOR SHARE` and triggers.
   - Character set **utf8mb4** (the migrations create every table as utf8mb4 explicitly).
   - The migration user needs CREATE, ALTER, INDEX, REFERENCES, TRIGGER, INSERT/UPDATE/DELETE/SELECT on the database. With binary logging on, creating triggers without SUPER also needs `log_bin_trust_function_creators=1`.
   - `lower_case_table_names`: any value works (tables are PascalCase and all SQL uses the exact case), but don't change it on an existing server.
   - Keep the default strict `sql_mode` (including `STRICT_TRANS_TABLES` and `ONLY_FULL_GROUP_BY`).
2. Set `DATABASE_URL` (`mysql://user:password@host:3306/database`, password URL-encoded) and a unique `SESSION_SECRET` of at least 32 characters.
3. Run `npx prisma migrate deploy` against the production database from a trusted release job.
4. Build with `npm run build`; start with `npm start`.

### Moving from the PostgreSQL releases

The migrations in `prisma/migrations/` are a fresh MySQL baseline; the PostgreSQL history is kept in `prisma/migrations-postgres-archive/` for reference and is never applied. A MySQL installation starts empty with `npx prisma migrate deploy`; existing PostgreSQL data has to be exported and imported separately (back up first, and verify payroll totals after the move).

## 4. Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | yes (non-Compose) | MySQL connection string, `mysql://user:password@host:3306/database` (MySQL 8.0.16+, utf8mb4) |
| `MYSQL_PASSWORD`, `MYSQL_ROOT_PASSWORD` | yes (Compose) | MySQL passwords; Compose refuses to start without them and interpolates `MYSQL_PASSWORD` into `DATABASE_URL` (use URL-safe characters) |
| `TEST_MYSQL_URL` | no (tests only) | MySQL server for the database-backed tests (default `mysql://root:root@127.0.0.1:3306`). Each suite creates and drops its own `hrms_t_*` database; nothing else is touched |
| `SESSION_SECRET` | yes (anything outside `development`/`test`) | JWT key; production and any other explicit `NODE_ENV` refuse missing values, values shorter than 32 characters, and values published in this repository (the dev secret, the `.env.example` placeholder, the demo secret) or that look like placeholders (`replace-with…`, `change-me`, `example`). Only `next dev` and the unit suite may fall back to the built-in dev secret |
| `TZ` | recommended (`UTC`) | Process timezone. Company calendar math uses `Company.timezone`, not this value |
| `TRUST_PROXY_HEADERS` | no (`false`) | Set `true` only behind a proxy that strips client-supplied forwarding headers. Per-address throttles (terminal PIN, forgot-PIN slips, unknown kiosk keys) only run when this is `true`; otherwise every caller would share one bucket, so only per-account / per-code limits apply |
| `ZAI_BASE_URL` + `ZAI_API_KEY` | no | Optional Nypun AI credentials. Both must be set; otherwise the SDK looks for a `.z-ai-config` JSON file (`{"baseUrl": "…", "apiKey": "…"}`) in the working directory, home directory or `/etc`. That file holds a secret: it is git- and docker-ignored |
| `TALLY_ENDPOINT` | no | Tally XML/HTTP fallback; company Settings normally wins |
| `TALLY_COMPANY` | no | Company to import into when several are open in Tally (blank = the active company) |
| `TALLY_EDUCATION_MODE` | no (`false`) | `true` for unlicensed TallyPrime (Educational mode), which only accepts vouchers dated the 1st, 2nd or 31st: sales and payroll vouchers move to the nearest allowed day in the same month |
| `TALLY_ALLOW_LOOPBACK` | no (`false` in production) | In production a Tally URL on localhost / 127.0.0.1 / ::1 is refused unless this is `true` or `TALLY_ENDPOINT` itself is a loopback URL; outside production loopback is allowed unless this is `false`. Link-local and cloud metadata addresses (169.254.0.0/16, fe80::/10) are always refused, and redirects from Tally are never followed |
| `COMPANY_GSTIN`, `COMPANY_STATE_CODE`, `COMPANY_ADDRESS`, `COMPANY_BANK` | no | Billing identity fallbacks (`COMPANY_BANK` is the bank line printed on invoice PDFs) |
| `DOCUMENT_KEY_HEX` | for documents/attachments | 64 hex characters (32 bytes) from a cryptographic generator. Encrypts employee documents and internal task attachments; back it up separately from the database. Losing it makes those files unrecoverable |
| `COMPLIANCE_REVIEWERS` | optional | Comma-separated Admin user IDs allowed to approve compensation schedules, in addition to the reviewers an administrator designates in Settings → Permissions → Compliance reviewers |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | for push notifications | From `npx web-push generate-vapid-keys`; subject is a `mailto:` or `https:` contact. Keep the private key secret; changing the pair silently invalidates every existing device subscription (users re-enable from the sidebar). Without them push stays off and only the in-app bell is used. Push needs HTTPS |
| `GRATUITY_ALLOW_240_DAYS` | no (`false`) | Opt-in jurisdiction-dependent service eligibility; requires compliance review (see below) |
| `CRON_SECRET` | for scheduled jobs | 32+ random characters sent as `Authorization: Bearer …` to `POST /api/cron/run` by your scheduler (reminders, alerts, approval SLAs, scheduled reports, leave year end, comp-off expiry; see [SCHEDULER.md](SCHEDULER.md)). Values under 24 characters are refused |
| `WEBAUTHN_RP_ID` | yes in production (for passkeys) | Registrable domain for passkeys (e.g. `hr.example.com`, no scheme or port). With `NODE_ENV=production` and no value, passkey enrolment and sign-in answer 503 instead of trusting the client-controlled `Host` header. In development an unset value means the request host (localhost, LAN hostnames). `npm run demo -- --prod` sets `localhost` for itself Also the public origin of sign-in redirects (`https://<rpID>`, or `WEBAUTHN_ORIGIN`): behind a reverse proxy the server only knows its listen address. |
| `WEBAUTHN_ORIGIN` | no | Exact WebAuthn origin when TLS terminates on another hostname; defaults to `https://<WEBAUTHN_RP_ID>` when that is set |
| `ALLOW_DEMO_SEED` | no (unset) | `true` lets `prisma/seed.ts` run with `NODE_ENV=production` (as in the Compose `migrate` container: `docker compose run --rm -e ALLOW_DEMO_SEED=true migrate npx prisma db seed`). For throwaway evaluation databases only: the seed creates known demo passwords. Never set it in the app's own environment |

## 5. Continuous integration

`.github/workflows/ci.yml` is authoritative. It uses `npm ci`, audits dependencies, generates and validates Prisma, runs ESLint, strict TypeScript, Vitest once with the coverage gate (against a `mysql:8.4` service container), a migration drift check (`prisma migrate diff --exit-code` against a MySQL shadow database), the production build, and the Playwright E2E suite against that build. A separate job builds the Docker image. A failing E2E run uploads the Playwright report.

## 6. Production checklist

- [ ] Generate a unique `SESSION_SECRET`; never use demo credentials or the example value
- [ ] Use HTTPS (session cookies are `secure` in production)
- [ ] Set `WEBAUTHN_RP_ID` to the deployment's domain (passkeys fail closed without it in production)
- [ ] Schedule `POST /api/cron/run` with `CRON_SECRET` (see [SCHEDULER.md](SCHEDULER.md))
- [ ] Do not seed production; newly created users receive a one-time random password and must change it
- [ ] Run `prisma migrate deploy` as a release step and take a backup first
- [ ] Configure daily database backups and test restoration
- [ ] Keep the process `TZ=UTC`; set each company's IANA timezone in Settings
- [ ] Review OT, late, payroll, geo-fence, tax, and leave policies before go-live
- [ ] Set `TRUST_PROXY_HEADERS=true` only for a correctly configured trusted edge proxy
- [ ] Restrict database and Tally network access
- [ ] Monitor `/api/health`, application logs, failed payroll runs, and the append-only `AuditLog`

## 7. Upgrades

Create schema changes with `npm run db:migrate`, review the generated SQL, commit it, and run `npm run db:deploy` on release. Never use `db push` against production.

The service worker caches public static assets only. Authenticated HTML and API data are never persisted, and logout purges caches left by older versions.

## Upload limits and gratuity configuration

Compose explicitly forwards the documented optional application variables from
`.env`; recreate the app container after changing them (`docker compose up -d`).
The `.env` file itself is not mounted or copied into the runtime image.

Set an ingress request-body limit (for example `client_max_body_size 4m` in nginx),
request timeouts and per-user rate limits. The application independently counts
streamed multipart bytes before parsing: documents allow a 3 MiB file in a
3,300,000-byte body; task attachments allow a 2 MiB file plus 512 KiB framing.
Chunked uploads work without a Content-Length header. These bounds include fields.

Gratuity defaults to five-year eligibility and rounds a service fraction strictly
exceeding six months up for the payable-years calculation. Dates use elapsed UTC
calendar anniversaries. DA is read from salary-structure earnings with code `DA`
(fixed or percent of basic); missing/invalid last-drawn salary fails closed.
Both preview APIs and settlement creation use the same calculation. Additional
contractual/discretionary amounts belong in `other`, not statutory gratuity.

`GRATUITY_ALLOW_240_DAYS=true` enables the jurisdiction-dependent four-year plus
240-day interpretation. Leave it false until a qualified compliance reviewer
has confirmed applicability and continuous-service evidence. Calendar elapsed
days alone do not establish legally qualifying days worked. Death/disablement,
other special eligibility rules, historical salary reconstruction, and treatment
under applicable current legislation require a separate reviewed process; this
engine is not legal advice or a replacement for that review. Validate basic/DA
against the last drawn wages before approving a settlement.

### Session upgrade note

Session JWTs now require distinct `hrms:session` and `hrms:terminal` audiences.
Deploying this change intentionally signs out existing sessions issued without
an audience; users must sign in again. Terminal tokens expire after 12 hours,
matching their cookie lifetime, and are rejected in the normal session cookie.

## Installable app (PWA)

- Served over HTTPS, the app is installable (Chrome/Edge "Install", Android "Add to Home screen", iOS Safari Share → Add to Home Screen). `public/manifest.json` and `public/sw.js` are served with no-cache headers; bump `VERSION` in `sw.js` when its logic changes and users get an **Update now** banner (no forced reload).
- The service worker never caches `/api/*` responses or pages: only hashed `/_next/static` assets, icons and the offline page. Signing out deletes the device's push subscription, the offline outbox/drafts (IndexedDB) and app caches.
- Offline, only self-service submissions (leave applications, expense/advance requests, petty-cash vouchers) wait in a per-user outbox and are sent with an `Idempotency-Key` when the connection returns, so a retry cannot create duplicates. Approvals, payroll, payments and invoices need a live connection.
- Run `npx prisma migrate deploy` so the `PushSubscription` and `IdempotencyKey` tables exist.
