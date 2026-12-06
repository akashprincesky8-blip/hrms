# Changelog

All notable changes to NupurHRMS are documented here. Format based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versioning is
semver-ish with `0.x` while the product is in MVP.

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
