# Changelog

All notable changes to Nypun HRMS are documented here. Format based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning is
semver-ish with `0.x` while the product is in MVP.

## [Unreleased] — Installable app (PWA), offline outbox, push notifications and module audit fixes

### Changed — database is now MySQL

- Nypun HRMS runs on MySQL 8.0.16+ (8.4 recommended) instead of PostgreSQL.
  `DATABASE_URL` is a `mysql://` URL; tables use `utf8mb4_unicode_ci`.
- A fresh baseline (`20270101000000_mysql_baseline`) and the payroll/attendance
  guard triggers (`20270101000100_mysql_guards`) replace the PostgreSQL
  migrations, which are kept in `prisma/migrations-postgres-archive/` for
  history. There is no in-place upgrade of a PostgreSQL database.
- Period and attendance-month locks are rows in `HrmsLock` (`src/lib/db-lock.ts`);
  interactive transactions default to READ COMMITTED.
- Integration tests create throwaway `hrms_t_*` MySQL databases instead of an
  embedded PostgreSQL; `npm run demo` uses the `hrms_demo` database.

### Added — installable app

- Full manifest (all icon sizes, maskable icons, shortcuts, `display_override`,
  launch handler), Apple/Windows meta tags and a safe-area aware viewport.
- **Install app** button (Chrome/Edge/Android prompt; Add-to-Home-Screen steps on
  iOS), hidden once the app runs installed.
- Service worker v8: hashed static assets cache-first, pages network-only with an
  offline fallback page, `/api/*` never cached (offline it answers 503 +
  `X-Offline: 1`). A new version shows **Update now** instead of reloading on its own.
- Mobile bottom navigation per role with a **More** menu, 44px touch targets,
  sticky desktop sidebar, Alt+1…9 menu shortcuts, page loading skeleton.
- **Offline outbox** (IndexedDB, per user): leave applications, expense/advance
  requests and petty-cash vouchers made offline are kept on the device and sent
  when the connection returns, with an `Idempotency-Key` so retries never create
  duplicates. Refused items stay visible with Retry/Discard; nothing is shown as
  submitted until the server accepts it.
- **Push notifications** (Web Push / VAPID): opt-in from the sidebar, generic
  text only (no salary or personal details), deep links, app-icon badge,
  subscription renewal and removal. New `PushSubscription` and `IdempotencyKey`
  tables (`prisma migrate deploy`).
- Sign-out removes the device's push subscription, offline data and app caches.

### Fixed — module audit

- Expired sessions no longer loop between `/login` and the app.
- Employees: edit loads and saves reporting manager, personal, bank and statutory
  fields; only changed fields are sent; **Create login** for employees without one;
  you can't exit yourself or the last active admin.
- Settings: departments/designations and holidays can be edited and deleted;
  errors and success messages are shown separately; labour-provider logins are
  read-only.
- Invoices: clients can be edited; drafts get a number only when issued; strict
  GSTIN check; place of supply printed and used for IGST vs CGST/SGST; discount
  can't exceed the subtotal; part payments; default GST rate from Settings.
- Employees and managers see their own approved payslips under **My payslips**.
- Terminal PIN changes end terminal sessions without signing the person out of
  the web app.
- Contractors: the maker of an invoice can't approve it; the form keeps input on error.
- Camera is allowed for face enrolment and the office kiosk (`Permissions-Policy`).
- A correct password on a suspended organization explains the suspension.

## [Unreleased, earlier] — Statutory payroll, access control and developer-experience fixes

### Fixed — payroll and compliance

- **TDS** uses the FY 2025-26 new-regime slabs up to 30%, the Section 87A
  rebate up to ₹12 lakh with marginal relief, and 4% cess (surcharge is not
  modelled). Companies still on the old built-in schedule move to the new
  one automatically; a schedule a company customised is kept. At ₹1 lakh a
  month TDS is now ₹0 (was ₹4,375).
- **PF wages = basic + DA** (salary component coded `DA`), for employee PF
  and the employer cost.
- **ESI coverage is judged without overtime**: an employee near the ₹21,000
  ceiling no longer loses ESI in a month with OT (OT still attracts the
  contribution).
- **Gratuity counts the last working day as served** (joining 2020-01-01,
  leaving 2024-12-31 is exactly five years).
- **Leave carry-forward survives years with no leave taken**: missing
  prior-year balances are rebuilt (never before the employee was added to
  Nypun HRMS) instead of carrying zero.
- **Late marks** deduct one half-day for every N marks (9 marks with N = 3
  is three half-days, was one).
- **Overtime defaults to 2× (Factories Act s.59)** for new companies; the
  night premium now also applies to week-off and holiday night work.
  Companies that saved their own multiplier keep it.
- **Paid overtime never exceeds the time actually worked** beyond the
  schedule that day (all worked time on a week-off or holiday), whatever an
  approver entered.
- **GST**: the place of supply falls back to the client's state when there
  is no GSTIN (B2C inter-state invoices get IGST); rates offered are 0, 5,
  18 and 40% with 12/28% kept as old slabs; CGST and SGST are always equal.
- **Tally**: payroll journals and payments respect Educational mode;
  ledger masters use Tally's own tags (`LEDSTATENAME`, `PARTYGSTIN`,
  `INCOMETAXNUMBER`, `ADDRESS.LIST`, `GSTREGISTRATIONTYPE`); characters XML
  1.0 forbids are stripped so one pasted control character cannot fail an
  import.
- **Hour-extension requests** use the company timezone for the shift end
  (an 18:00 IST closing was read as 23:30).

### Fixed — security

- HR can no longer change an administrator's employee record, nor their own
  salary, bank details or employment status; exiting the last active admin
  is refused; changing between non-exit statuses no longer re-enables a
  login an admin disabled.
- Terminal PIN throttling counts failures only, and per-address buckets run
  only behind a trusted proxy (`TRUST_PROXY_HEADERS=true`), so one busy or
  hostile client can no longer lock every company's terminal.
- Kiosk device budget is per registered device, checked after the key, so
  guessing a key prefix cannot exhaust a real device's budget.
- A code + PIN terminal session only ever sees its own attendance, even for
  an HR or Admin account.
- Forgot-PIN slips: same answer for known and unknown codes, no names
  revealed, per-company slips when codes collide, HR previews whose slip it
  is before confirming, and a slip can be used once even under concurrency.
- Managers review hour-extension requests only for their own team.
- Buddy-punch secrets expire after two minutes.
- Self face enrolment is for a first enrolment only; replacing a face needs
  an HR/Admin reset.
- Production refuses the `.env.example` placeholder and other published or
  placeholder-looking `SESSION_SECRET` values.
- The cron secret is compared in constant time.
- Employee codes are stored upper-case (a migration normalises existing
  ones), so lower-case codes work at the terminal and PIN screens.

### Changed — developer experience

- `npm run demo` copies the face-recognition assets; `--skip-build` reuses
  an existing production build; the banner shows the real port.
- Playwright runs on its own port (3100, `E2E_PORT`) and never reuses a
  server in CI, which now tests the production build it just made.
- CI runs the test suite once (with coverage), checks migrations against
  `schema.prisma`, and builds the Docker image. A migration aligns foreign
  keys and index names so that check passes.
- `.dockerignore` excludes videos, docs, tests and `.auth/`; `.z-ai-config`
  is git- and docker-ignored; AI credentials can come from `ZAI_BASE_URL` +
  `ZAI_API_KEY`.
- README Docker quickstart uses a hex Postgres password; docs list the
  platform and Tally routes, `COMPANY_BANK`, `TALLY_COMPANY`,
  `TALLY_EDUCATION_MODE`; README module list and model count are current.
- `@types/node` matches the Node 20 runtime.

## [Unreleased, earlier] — Nypun HRMS rename, Tally Educational mode, flow fixes

### Changed

- **Renamed to Nypun HRMS** (UI, emails `@nypunhrms.dev`, employee codes
  `NYP###`, package `nypun-hrms`). Database names, cookie names and the
  licence holder are unchanged.
- **Tally vouchers are accounting vouchers** (`ALLLEDGERENTRIES.LIST` with
  `ISDEEMEDPOSITIVE`) and carry the invoice number in `REFERENCE`; imports
  are checked for created/altered counts, errors and exceptions.

### Added

- **Tally Educational mode** (Settings → Billing & Tally or
  `TALLY_EDUCATION_MODE`): posts vouchers on the 1st/2nd/31st that
  unlicensed TallyPrime accepts, keeping the real invoice date in the
  narration. Target company via `Tally company` / `TALLY_COMPANY`.
- **Push masters** (`POST /api/tally/masters`, ADMIN/HR): creates only the
  party, Sales, GST and Round Off ledgers missing from Tally; vouchers are
  refused with `409` until they exist. Status shows the open company and
  missing ledgers; the invoices page gains a reconciliation card.
- `npm run demo -- --prod` runs the demo as a production build.
- **Settings → Locations & geo-fence** and **Settings → Leave types**:
  add / edit / delete plants (with "use this device's location" and a
  25–5000 m radius) and leave types (quota, monthly accrual, carry forward,
  encashable, paid, document needed). New APIs `/api/locations` and
  `/api/leave/types` (ADMIN/HR); deleting a location with employees or a
  leave type with requests/balances is refused with `409`. New
  organizations start with CL / EL / SL.
- Settings is ordered in setup order (Organization setup first, then the
  rule engines) with headings that say what saves instantly and what needs
  **Save settings**.
- Shift creation asks for grace and break minutes.
- The holiday calendar has a year selector; adding next year's holiday
  switches to that year instead of the holiday vanishing from the list.
- The Leave page lists every leave type with its projected opening balance
  (previously a new employee saw "No leave balances" until they applied).
- Invoice line items have column headings (Description, HSN/SAC, Qty,
  Rate, GST).
- **Passkey punches work end to end**: `GET /api/webauthn/authenticate`
  mints the PWA challenge, check-in/check-out verify the assertion, and the
  office kiosk attaches a `KIOSK_PUNCH` assertion when the policy sets
  `passkeyRequired`. The shared terminal's code+PIN session is exempt (its
  PIN already is a second factor), so enabling the policy no longer locks
  anyone out of punching.
- **Session secret hardening**: only `next dev` and the unit suite may fall
  back to the built-in development secret; production *and any other explicit
  `NODE_ENV`* refuse missing, known-demo, or shorter-than-32-character
  `SESSION_SECRET` values at startup.
- **Signed AI chat history**: assistant turns are accepted back only with the
  HMAC the server issued with the reply, so a client cannot fabricate
  "assistant" messages to steer the model.
- **Shared toast notifications** (`toast.error/success/info` +
  `<ToastHost/>` in the root layout): sign-out failures on the HRMS shell and
  the platform console now surface instead of silently bouncing.
- The office-device rate limit uses the shared PostgreSQL limiter like every
  other production throttle (was per-process in memory).
- `GET /api/invoices` is paginated (`page`/`pageSize`, `totalPages` in the
  response) and the invoices page walks every page, so records past the first
  200 are reachable again.
- Overtime status filters are typed as `OvertimeStatus` instead of cast with
  `as never`, so a typo'd status fails the build instead of silently changing
  payroll/report filtering.
- New integration tests for the users guards, cron-secret reminders, device
  keys, audit access, Tally reconciliation, the Postgres rate limiter and the
  passkey policy; new unit tests for team scoping, report rows, geo-fence
  maths and AI history signatures. CI's audit gate now fails on **high**
  advisories (was critical-only).
- Deep, chapter-wise Hinglish tutorial (15 chapters, one file per chapter
  plus a full video with chapter markers).
- Hinglish narrated walkthrough video, a platform-admin video and a
  20-second teaser (replacing the old NupurHRMS videos).

### Security

- `npm audit` now reports **0 vulnerabilities** (was 21): zod 3 → 4.6,
  Vitest 2 → 4.1 (+ coverage-v8), ESLint 8 → 9 with a flat config
  (`eslint.config.mjs`), PostCSS inside Next pinned to the patched release
  via `overrides`, and Prisma's config dependencies (`effect`,
  `deepmerge-ts`) overridden to fixed versions.
- Validation errors now name the field (`Email is required`,
  `Date of joining: Date must be in YYYY-MM-DD format`) instead of zod's
  generic text.
- `npm test` / `npm run test:coverage` start Vitest through
  `scripts/vitest.mjs`, which normalises the Windows drive letter (Vitest 4
  fails every suite when the shell reports `c:` instead of `C:`). Coverage
  floors were re-baselined for Vitest 4's AST-aware branch counting.

### Fixed

- Regularization requests for future check-out times or days before the
  date of joining are refused (approving one used to create future
  attendance); the date picker stops at today.
- Managers and HR can no longer approve or reject their own leave,
  overtime or regularization (admins still can).
- Late report and attendance summary use the shift's own grace period,
  like payroll, so late-mark counts match.
- Leave-type quantities are returned as numbers, not decimal strings.
- Phone layout of the attendance punch card no longer squeezes the
  check-in status into a narrow column.
- Typing in any modal form lost focus after every keystroke (the dialog
  re-focused itself on each render).
- Add employee failed with "Date must be in YYYY-MM-DD format" unless a
  joining date was picked (now defaults to today); salary field showed a
  leading `0`.
- Timestamps (Tally activity, notifications, announcements, payslip
  "Generated") showed the previous day between 00:00 and 05:30 IST; the
  Tally sync "from" date had the same UTC slip.
- Reports counted the current, unfinished day as absent.
- Demo seed: attendance now starts on the 1st of the previous month and
  follows the company's single weekly off, so the demo payroll no longer
  shows phantom loss-of-pay days; timestamps are seeded in company time.
- Attendance/dashboard times use the company timezone; employees opening
  restricted pages by URL are redirected to the dashboard.

## [Unreleased, earlier] — Security & correctness hardening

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

## [0.3.0] — Nypun AI (GLM-powered features)

### Added

- **Nypun AI assistant** — floating chat on every page, grounded in a
  role-scoped live data snapshot (own attendance/leave for employees;
  headcount, today's attendance, pending approvals, OT hours, departments
  and announcements for approvers). English / Hindi / Hinglish.
- **`POST /api/ai/assistant`** — validated, rate-limited (10/min) chat
  endpoint; system prompt carries only data the caller's role may see.
- **Announcement writer** — Admin/HR type key points + tone
  (formal / friendly / urgent / celebratory) and Nypun AI drafts a polished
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
