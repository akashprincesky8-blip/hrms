# Contributing to Nypun HRMS

Thanks for helping build the best HR platform for every industry!

## Dev setup

```bash
git clone <repo-url> && cd nypun-hrms
npm ci
cp .env.example .env          # set DATABASE_URL + SESSION_SECRET
npm run demo                  # easiest: embedded PG + seed + dev server
# or: npm run db:deploy && npm run db:seed && npm run dev
```

## Commands

| Command | What it does |
| --- | --- |
| `npm run dev` | Next.js dev server |
| `npm run demo` | embedded PostgreSQL + seed + dev server |
| `npm run typecheck` | strict TypeScript check |
| `npm test` | Vitest unit tests (rule engines) |
| `npm run build` | Prisma generate + production build |
| `npm run db:deploy` / `db:migrate` / `db:seed` | Migrations & seed |

## Ground rules

1. **Policy math goes in the engines** (`src/lib/rules.ts`) as pure functions, with tests. UI never re-implements OT/late/payroll math.
2. **API routes**: validate input with Zod, authorize with `requireAuth(roles)`, scope every query by `companyId`, return errors through the `handle` wrapper.
3. **Schema changes**: update `prisma/schema.prisma`, create a migration (`npm run db:migrate`), keep the seed working.
4. **TypeScript strict**: `npm run typecheck` must pass; avoid `any` (use `unknown` + narrowing or Prisma types).
5. **UI**: Tailwind utility classes with the shared components in `src/components/ui.tsx`; keep pages client-side and data via the REST API.
6. **Commits**: conventional style (`feat:`, `fix:`, `docs:`, `chore:`) — one logical change per PR.

## PR checklist

- [ ] `npm run typecheck` passes
- [ ] `npm test` passes (add tests for new engine behaviour)
- [ ] `npm run build` passes
- [ ] Docs updated when behaviour or endpoints change (`docs/API.md`, `docs/MODULES.md`)
- [ ] No secrets committed; new env vars added to `.env.example` and documented

## Areas that need help (see docs/ROADMAP.md)

Recruitment & performance UI · skills matrix UI · biometric device adapters · offline punch queue · roster planner · payslip PDF · WhatsApp/e-mail notifications · Hindi localization · tests.

## License

By contributing you agree that your contributions are licensed under the MIT License.

Use committed migrations (`npm run db:deploy`) for local databases too. `db:push` does not install the SQL payroll guard triggers and is not a substitute for migrations.

The unit suite also runs database-backed API tests using an isolated embedded
PostgreSQL instance and a separate Prisma driver-adapter client. `npm test` and
`npm run test:coverage` generate that test client automatically; they never use
or reset your configured application database. The Playwright suite uses the
seeded demo database described above.

For authentication changes, retain tests that exercise real JWT signing, cookie
selection, `getFreshSession` and `requireAuth` against the isolated PostgreSQL DB
(`tests/session-boundary.integration.test.ts`). Mocking `getFreshSession` is useful
for route scoping tests but cannot prove session-purpose isolation or revocation.
Run `npm run lint` and `npm run test:coverage` as well as typecheck before review.
