# Contributing to Nypun HRMS

Thanks for helping build the best HR platform for every industry!

## Dev setup

```bash
git clone https://github.com/akashprincesky8-blip/hrms.git && cd hrms
npm ci
cp .env.example .env          # set DATABASE_URL + SESSION_SECRET
npm run demo                  # easiest: local MySQL (hrms_demo) + seed + dev server
# or: npm run db:deploy && npm run db:seed && npm run dev
```

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Next.js dev server |
| `npm run demo` | creates the `hrms_demo` MySQL database, migrates, seeds, starts the dev server |
| `npm run typecheck` | strict TypeScript check |
| `npm test` | Vitest unit + MySQL integration tests (throwaway `hrms_t_*` databases) |
| `npm run test:coverage` | same suite with the coverage gate CI enforces |
| `npm run lint` | ESLint (CI fails on any warning) |
| `npm run test:e2e` | Playwright end-to-end suite (starts its own demo on port 3100) |
| `npm run build` | Prisma generate + production build |
| `npm run db:deploy` / `db:migrate` / `db:seed` | Migrations & seed |
| `npm run platform:provision` | create a platform administrator (see docs/PLATFORM_ADMIN.md) |

## Ground rules

1. **Policy math goes in the engines** (`src/lib/rules.ts`) as pure functions, with tests. UI never re-implements OT/late/payroll math.
2. **API routes**: validate input with Zod, authorize with `requireAuth(roles)`, scope every query by `companyId`, return errors through the `handle` wrapper.
3. **Schema changes**: update `prisma/schema.prisma`, create a migration (`npm run db:migrate`), keep the seed working.
4. **TypeScript strict**: `npm run typecheck` must pass; avoid `any` (use `unknown` + narrowing or Prisma types).
5. **UI**: Tailwind utility classes with the shared components in `src/components/ui.tsx`; keep pages client-side and data via the REST API.
6. **Commits**: conventional style (`feat:`, `fix:`, `docs:`, `chore:`) — one logical change per PR.

## PR checklist

- [ ] `npm run typecheck` passes
- [ ] `npm run lint` passes with no warnings
- [ ] `npm test` passes (add tests for new engine behaviour)
- [ ] Schema changes come with a migration; CI's drift check (`prisma migrate diff --exit-code`) must stay clean
- [ ] `npm run build` passes
- [ ] Docs updated when behaviour or endpoints change (`docs/API.md`, `docs/MODULES.md`)
- [ ] No secrets committed; new env vars added to `.env.example` and documented

## Areas that need help (see docs/ROADMAP.md)

Recruitment & performance UI · skills matrix UI · biometric device adapters · offline punch queue · roster planner · payslip PDF · WhatsApp/e-mail notifications · Hindi localization · tests.

## License

By contributing you agree that your contributions are licensed under the MIT License.

Use committed migrations (`npm run db:deploy`) for local databases too. `db:push` does not install the SQL payroll guard triggers and is not a substitute for migrations.

The unit suite also runs database-backed API tests. Each test file creates its
own throwaway `hrms_t_*` database on the MySQL server in `TEST_MYSQL_URL`
(default `mysql://root:root@127.0.0.1:3306`), applies the committed migrations
and drops the database afterwards (`tests/helpers/test-db.ts`). They never use or
reset your configured application database. The Playwright suite uses the seeded
`hrms_e2e` demo database (`E2E_DATABASE_URL`).

For authentication changes, retain tests that exercise real JWT signing, cookie
selection, `getFreshSession` and `requireAuth` against the isolated MySQL test database
(`tests/session-boundary.integration.test.ts`). Mocking `getFreshSession` is useful
for route scoping tests but cannot prove session-purpose isolation or revocation.
Run `npm run lint` and `npm run test:coverage` as well as typecheck before review.
