# NupurHRMS — CI Setup (GitHub Actions)

The repository ships with a ready-made CI pipeline. Because workflow files under
`.github/workflows/` cannot be created through the contents API used for the
initial bulk push, this reference copy is stored in `docs/`. Enable CI with the
one-time manual step below.

## Enable CI (one-time, ~30 seconds)

1. On GitHub, open the repo → **Add file → Create new file**.
2. Name the file: `.github/workflows/ci.yml`
3. Paste the YAML below, commit to `main`.
4. Done — the CI badge in the README goes live and every push/PR runs:
   **install → prisma generate → typecheck → unit tests → production build**.

## Workflow content (`.github/workflows/ci.yml`)

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

jobs:
  build:
    runs-on: ubuntu-latest

    steps:
      - uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: npm

      - name: Install dependencies
        run: npm ci || npm install

      - name: Generate Prisma client
        run: npx prisma generate

      - name: Typecheck
        run: npm run typecheck

      - name: Unit tests
        run: npm test

      - name: Build
        run: npm run build
        env:
          DATABASE_URL: postgresql://ci:ci@localhost:5432/ci?schema=public
          SESSION_SECRET: ci-only-secret-not-used-at-build-time
```

## Notes

- The build step does not require a running PostgreSQL — pages render client-side and all state is behind the API layer; the dummy `DATABASE_URL` only satisfies Prisma's env check at generate time.
- `npm ci || npm install` keeps CI green with or without a committed lockfile.
- Expected result on a healthy commit: all steps pass in roughly 2–3 minutes.
