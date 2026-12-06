# NupurHRMS — Deployment Guide

## 1. Zero-setup demo (local)

```bash
npm install
npm run demo
```

`scripts/demo.mjs` boots an **embedded PostgreSQL** (port 55432, data in `.embedded-pg/`), pushes the Prisma schema, seeds a demo manufacturing company (12 employees, 30 days of attendance with late arrivals and overtime) and starts Next.js on port 3000. Sign in with `admin@nupurhrms.dev / Admin@123`.

Stop with `Ctrl+C` (shuts the database down cleanly). Re-running keeps the seeded data (`persistent: true`); delete `.embedded-pg/` for a factory reset.

## 2. Docker Compose (self-host)

```bash
docker compose up --build -d
# first boot only:
docker compose exec app npx prisma db push
docker compose exec app npx prisma db seed    # optional demo data
```

- App on `http://localhost:3000`, PostgreSQL 16 with a healthcheck and a named volume.
- Set a real `SESSION_SECRET` in `docker-compose.yml` before going live.
- The image is a multi-stage build using Next.js `standalone` output (small runtime layer, non-root user).

## 3. Vercel (or any Node host) + managed Postgres

1. Create a PostgreSQL database (Neon, Supabase, RDS, Cloud SQL…).
2. Set environment variables:
   - `DATABASE_URL` — Postgres connection string
   - `SESSION_SECRET` — long random string (`openssl rand -base64 48`)
3. Once, from your machine or CI: `DATABASE_URL=... npx prisma db push` (or `prisma migrate deploy` after committing migrations).
4. Deploy the repo; build command `npm run build`, start `npm start`.

## 4. Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | yes | PostgreSQL connection string |
| `SESSION_SECRET` | yes (prod) | JWT signing secret for session cookies |

## 5. Production checklist

- [ ] Strong `SESSION_SECRET` (not the demo value)
- [ ] HTTPS in front of the app (cookies set `secure` when `NODE_ENV=production`)
- [ ] Change all seeded demo passwords or run without seed
- [ ] Database backups (daily dump) + volume snapshots
- [ ] Set the correct deployment timezone — attendance "days" and shift math use server-local time (`TZ=Asia/Kolkata` for India)
- [ ] Review rule engines in Settings for your policies before go-live
- [ ] Restrict DB network access; run the container as non-root (Docker image already does)
- [ ] Monitor: Next.js logs + `AuditLog` table

## 6. Upgrades

- Schema changes: commit migrations (`npx prisma migrate dev`) and run `npx prisma migrate deploy` on release.
- The PWA service worker is versioned by the `CACHE` constant in `public/sw.js` — bump it when precache contents change so clients refresh.
