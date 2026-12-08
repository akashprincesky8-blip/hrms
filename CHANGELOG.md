# Changelog

All notable changes to NupurHRMS are documented here. Format based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning is
semver-ish with `0.x` while the product is in MVP.

## [Unreleased] — Security & correctness hardening

### Added

- **Session revocation** — `User.tokenVersion` (migration
  `20261208000300_token_version_payroll_heartbeat`): password changes, admin
  resets, deactivation and employee exit revoke outstanding JWTs immediately.
- **Notifications API + dashboard UI** — `GET/PATCH /api/notifications`
  (mark one/all read); the dashboard now renders unread notifications.
- **Audit trail read endpoint** — `GET /api/audit` (ADMIN, paginated) and
  audit writes on the remaining mutating routes (punches, logout, shifts,
  departments, holidays, clients, announcements, OT/leave requests).
- **Payroll month locking** — mutations for dates inside a COMPLETED/LOCKED
  payroll month are rejected with `409` across punches, regularization,
  overtime and leave.
- **Leave opening balances** — first balance of a year now applies monthly
  accrual proration and capped carry-forward (`src/lib/leave.ts`).
- **Structured logging** — `src/lib/logger.ts` JSON log lines wired into the
  API error handler, AI client and payroll runner.
- **DX** — `.nvmrc` (Node 20), `.dockerignore`, Dependabot, CI dependency
  audit step; package version aligned to 0.4.0.

### Fixed

- **Login throttling/timing** — dual per-email+IP and per-email buckets with
  peek-then-consume-on-failure, dummy bcrypt compare for unknown accounts,
  `LOGIN_SUCCESS` auditing; password change is throttled (5/15 min).
- **Salary privacy** — payslip list is ADMIN/HR-only for all-employee views
  (managers see their own); settings GET redacts billing JSON and geo
  coordinates for managers; run totals hidden from employees.
- **Tenant FK validation** — employee PATCH and department announcements
  verify referenced records belong to the caller's company; announcement
  lists are audience-scoped (department posts no longer leak company-wide).
- **Race conditions** — overtime approval (claim + caps) and invoice payment
  edits now run in Serializable transactions; serialization conflicts map to
  `409`.
- **Payroll correctness** — overnight-shift late math unwraps post-midnight
  check-ins; per-shift grace honoured; worked days are never also paid as
  leave; synthetic half-day leave is not counted as present; net pay floored
  at zero; stale `PROCESSING` runs (`PayrollRun.updatedAt` heartbeat) can be
  retried instead of blocking the month for 30 minutes.
- **Validation** — shift `HH:MM` range-checked end-to-end (`parseHHMM`
  throws, routes validate), employees `?status=` validated (`400` not `500`),
  punch coordinates must be supplied as a pair, corrupt stored timezones fall
  back instead of throwing `RangeError`.
- **Pagination** — `/api/employees`, `/api/users`, `/api/audit` accept
  `page`/`pageSize` with meta; other list endpoints are explicitly bounded.
- **Billing** — `amountInWordsINR` paise rounding carries into rupees (no
  more "undefined"); Tally dates and invoice PDF dates use UTC calendar
  dates.
- **Exports** — CSV cells that look like spreadsheet formulas are neutralised.
- **Ops safety** — demo login buttons hidden in production builds; seed
  refuses to run in production without `ALLOW_DEMO_SEED=true` and is now
  deterministic (seeded PRNG, UTC dates); `docker-compose.yml` requires
  `POSTGRES_PASSWORD` from `.env` instead of a hardcoded password; service
  worker precache no longer fails wholesale if an icon is missing.

## [0.4.0] — Invoices, Tally ERP integration & test automation

### Added

- **Billing data model** — `Client`, `Invoice`, `InvoiceLine`, `TallySyncLog`
  Prisma models plus per-company billing settings (`CompanySettings.billingJson`).
- **GST invoicing** — server-computed totals: proportional discount allocation,
  CGST+SGST for intra-state vs IGST for inter-state (decided from GSTIN state
  codes), rupee round-off, `PREFIX-FY-0001` financial-year numbering, strict
  status transitions (DRAFT → ISSUED → PARTIALLY_PAID/PAID/CANCELLED).
- **Invoice PDF** — GST tax-invoice layout (pdfkit) with both GSTINs, place of
  supply, tax break-up, round-off and amount in Indian words.
- **Tally ERP integration** (shaped after the public Tally XML connectors) —
  ledger master + sales-voucher XML exports (`erp9` / `prime2.0` / `prime2.1`
  namespaces), direct push to the Tally XML/HTTP server, connection status card
  and sync log in the UI. Pushed invoices are stamped and skipped to avoid
  duplicate vouchers (imports are not idempotent).
- **SSRF-safe Tally sync** — private-LAN-only targets on the configured port,
  one-shot DNS resolution with socket pinning, no redirects/proxies/credentials,
  5 MB XML cap, 92-day voucher window, `LINEERROR`/`ERRORS` reply detection,
  every export/sync/status written to `TallySyncLog`.
- **Invoices & Tally page** — three tabs (Invoices / Clients / Tally sync) with
  invoice lifecycle actions, client ledger management and export buttons;
  Settings gained a Billing & Tally card (GSTIN, ledgers, endpoint, version).
- **Playwright E2E suite** — 34 tests across auth flows, all 10 pages, the
  invoice→Tally workflow (client + invoice creation, PDF download, XML export
  envelope, SSRF rejection), API authz smoke and employee-role RBAC, with a
  storage-state setup project so the sign-in rate limiter is not tripped
  (`npm run test:e2e`).
- **62 unit tests** — billing math, numbering, amount-in-words, XML builders,
  Tally error detection and SSRF endpoint guards (`tests/billing.test.ts`).
- **Docs** — `docs/INTEGRATIONS.md` covers the full Tally setup, workflow,
  XML shapes and safety model.

### Fixed

- `downloadCsv` in `src/lib/client.ts` was syntactically broken and silently
  masked by the TypeScript incremental cache — fixed and verified with a clean
  (cache-free) typecheck.
- Login form labels were not programmatically associated with their inputs
  (screen-reader / automation a11y bug) — now `htmlFor` + `id` linked.
- `pdfkit` is loaded outside the bundler (`serverExternalPackages`) so invoice
  PDFs render on the server.

### Security

- CSP, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy` and
  `Permissions-Policy` headers on every route; production CSP drops `unsafe-eval`.

## [0.3.0] — Nupur AI (GLM-powered features)

### Added

- **Nupur AI assistant** — floating chat on every page, grounded in a
  role-scoped live data snapshot (own attendance/leave for employees;
  headcount, today's attendance, pending approvals, OT hours, departments
  and announcements for approvers). English / Hindi / Hinglish.
- **`POST /api/ai/assistant`** — validated, rate-limited (10/min) chat
  endpoint; system prompt carries only data the caller's role may see.
- **Announcement writer** — Admin/HR type key points + tone
  (formal / friendly / urgent / celebratory) and Nupur AI drafts a polished
  title + body into the publish form; publishing stays manual.
- **`POST /api/ai/announcement`** — drafts return strict JSON, validated and
  length-clamped before reaching the UI (5/min).
- **Report insights** — "AI Insights" on the Reports page turns the monthly
  attendance / late / overtime table into a narrative analysis (summary,
  trends, 3 recommendations, watch-outs) computed from server-side verified
  rows (`POST /api/ai/insights`, 6/min).
- **`src/lib/ai.ts`** — shared GLM client (single instance, 45–60 s timeouts,
  503 mapping), history trimming, JSON extraction and prompt builders,
  covered by 12 new unit tests (`tests/ai.test.ts`; suite now 37 tests).
- **`src/lib/reports.ts`** — monthly report aggregation extracted from the
  reports route so the table, CSV export and AI insights share one code path.

### Notes

- AI runs through `z-ai-web-dev-sdk` (backend only) and degrades gracefully:
  without configured GLM credentials every other feature works unchanged and
  AI endpoints answer with a friendly 503 message.

## [0.2.0] — Hardening & admin console

### Added

- **Org management UI** in Settings: create departments and designations,
  maintain the company holiday calendar and publish dashboard announcements.
- **`GET/POST/DELETE /api/holidays`** — holiday calendar feeds the OT engine's
  holiday multiplier and the dashboard "next holiday" card.
- **`GET/POST/DELETE /api/announcements`** — broadcast messages to every dashboard.
- **Employee profile viewer** — org info, bank and statutory IDs, salary
  structure, linked login role, all in one modal.
- **Employee status management** — set ACTIVE / ON_LEAVE / SUSPENDED / EXITED
  from the edit dialog; exits deactivate the login automatically and can be
  reversed by flipping status back.
- **CSV export** for the employee list and for monthly payslips.
- **Printable payslip** — print / save-as-PDF with a print-only stylesheet.
- **Self-service leave cancellation** — employees can cancel their own pending
  leave requests (balance is released automatically).
- **Login rate limiting** — 10 attempts per email+IP in 5 minutes, then `429`
  with `Retry-After`; in-memory sliding window (`src/lib/ratelimit.ts`).
- **Route-level resilience** — `error.tsx` boundary with retry, `loading.tsx`
  suspense state, and a branded `not-found.tsx` 404 page.
- Password show/hide toggle on the sign-in form.
- Expanded unit tests: PF ceiling, ESI ceiling crossing, late deduction lines,
  paid-days math, rounding, month boundaries (incl. leap years), rate limiter.

### Changed

- Employee delete is now a **soft exit** (status `EXITED` + login deactivated)
  instead of a hard delete that broke on foreign keys and destroyed statutory
  history.
- `GET /api/settings` now returns `viewer.role` so the UI can gate admin cards.
- `GET /api/leave` now returns `viewerEmployeeId` for owner-scoped actions.
- Service worker cache bumped to `nupurhrms-v2` to pick up the new shell.

### Fixed

- Invalid `dateOfJoining` / `dateOfBirth` input crashed employee creation with
  a 500; dates are now validated with Zod before reaching Prisma.

## [0.1.0] — Initial MVP

- Attendance with geo punch-in, late/early-leave detection, regularization.
- Manufacturing-grade overtime engine (blocks, rounding, multipliers, caps).
- Late-arrival engine (grace, late marks, half-day LOP, deductions).
- Shift types + roster assignments; shift-aware attendance.
- Leave types, balances with carry-forward, apply → approve flow.
- Payroll runs with India statutory presets (PF / ESI / PT / TDS) or global mode.
- Role-based access (Admin / HR / Manager / Employee) with JWT session cookies.
- Installable PWA with offline-friendly shell, embedded-postgres demo mode,
  Docker deployment, CI reference and full documentation set.
