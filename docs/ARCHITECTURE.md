# Nypun HRMS — Architecture

## 1. Overview

Nypun HRMS is a single Next.js application (App Router) that serves both the user interface and the REST API, backed by MySQL 8.0.16+ through Prisma. The product is designed around three principles:

1. **Policy is data, not code.** Overtime, late-arrival and payroll behaviour live in per-company JSON rule sets, editable at runtime and validated with Zod.
2. **Factory-floor first.** Shifts, overnight rotations, geo-fenced punches, OT caps and escalation flows are first-class concepts, not plugins.
3. **One deployable unit.** The whole system runs as one Node process + one MySQL database, which keeps self-hosting and Vercel-style deployments equally simple.

```
                    ┌──────────────────────────────────────────┐
   Browser / PWA ──▶│  Next.js (port 3000)                     │
                    │  ├─ middleware.ts      session gate      │
                    │  ├─ /app pages         client UI         │
                    │  └─ /api route handlers REST endpoints │
                    │        │                                │
                    │        ├── lib/auth.ts    JWT verify    │
                    │        ├── lib/attendance.ts shift/punch│
                    │        ├── lib/rules.ts   OT/Late/Payroll engines
                    │        └── lib/db.ts      Prisma client │
                    └────────────────────┬─────────────────────┘
                                         │
                                   MySQL 8.0.16+ (utf8mb4)
```

## 2. Authentication & authorization

- **Sessions**: email + password (bcrypt hash) → signed JWT (`jose`, HS256) stored in an `httpOnly`, `sameSite=lax` cookie for 7 days. `secure` is enabled in production.
- **Edge middleware** (`src/middleware.ts`) verifies the cookie for every page route and redirects to `/login`; API routes verify again server-side (`requireAuth`) — the middleware is UX, the API check is the security boundary.
  - The middleware runs at the edge and cannot read the company's permission overrides (they live in the database), so its page gates are by role. `/attendance/corrections` and `/attendance/devices` are sent to ADMIN and HR only: a manager who was granted the matching permission (`attendance.correct` or `devices.manage`) in Settings > Permissions is still redirected away from those pages, although the APIs behind them would accept the request. Grant such work to an HR login, or use the API, until the page gates read permissions.
- **RBAC**: four roles — `ADMIN`, `HR`, `MANAGER`, `EMPLOYEE`.
  - Admin: everything + Settings (rule engines).
  - HR: employees, payroll runs, approvals, reports.
  - Manager: self/direct reports for directory, roster, reports, OT and leave. No payroll or attendance correction review.
  - Employee: own attendance/OT/leave/late requests + punch from PWA.
- Fresh role and `isActive` are re-read from the database on every request (`getFreshSession` through `requireAuth`), so deactivating a user is instant.

## 3. The rule engines

All policy math lives in pure functions (`src/lib/rules.ts`) — no database, no framework — which makes it unit-testable and portable:

| Engine | Responsibility |
| --- | --- |
| **OvertimeEngine** (`computeOvertime`) | OT minutes beyond the scheduled shift → min-block filter → rounding → category multiplier (weekday / week-off / holiday / night) → daily → weekly → monthly caps |
| **LateArrivalEngine** (`computeLateArrival`, `aggregateLateMonth`) | Late minutes beyond grace → monthly late-mark aggregation → half-day LOP trigger → deduction amount (per-minute / per-mark / half-day) → escalation threshold |
| **PayrollEngine** (`computePayroll`) | Structure components (fixed / % of basic) → full earnings plus one auditable gross-rate LOP deduction → OT pay at logged multiplier → statutory deductions (India preset: PF wage ceiling, ESI gross ceiling, PT slabs, TDS estimate with standard deduction; global preset: none) → net pay |

Company rules are stored in `CompanySettings.otRuleJson / lateRuleJson / payrollJson` and merged over safe defaults at read time (`getCompanySettings`), so a new company works before it configures anything.

**Punch pipeline** (check-in / check-out / regularization approval all converge on one path):

```
resolveShift(roster → employee default → company first shift)
        → holiday / week-off check
        → computeLateArrival(shift start, punch time, monthLateCount)
        → computeOvertime(worked vs scheduled, caps, multipliers)
        → AttendanceRecord(status, late, worked, OT) + OvertimeLog(auto)
```

**Office kiosk punch path** (same rules, different caller):

```
/clock (shared phone, activated once with a device key)
        → camera frame stays on the phone; face-api produces a 128-d descriptor
        → POST /api/punch {identify, descriptor}  (device key only)
             server 1:N match against the company's templates (never sent to a device)
             → 90 s signed identity token + single-use KIOSK punch code (slip, 2 min)
        → POST /api/punch {punch, identity, slip, evidence, lat/lng/locatedAt}
             slip checked, face re-checked (FaceAttempt)
        → geofence of the DEVICE's fresh position (locatedAt ≤ 2 min) against its
          registered coordinates (or its plant's), not the employee's phone
        → performCheckIn / performCheckOut  (identical to the PWA path; slip consumed)
```

`src/lib/punch.ts` holds the single punch pipeline shared by the PWA routes, the
kiosk and regularization approval, so a new caller can never skip geofence,
payroll-lock, leave, gate-pass or presence rules. `src/lib/kiosk.ts` holds the
device-key authentication and the HMAC proofs (identity token, buddy secret);
`src/lib/presence.ts` decides which evidence a punch needs and fails closed.

## 4. Data model (Prisma)

71 models grouped by domain (see `prisma/schema.prisma`):

- **Tenancy & identity**: `Company`, `CompanySettings`, `User`, `Employee` (one optional `User` per employee)
- **Organization**: `Department` (self-referencing tree), `Designation`, `Location` (geo-fence radius per site)
- **Time**: `ShiftType` (incl. overnight), `ShiftAssignment`, `ShiftSwapRequest`, `AttendanceRecord` (unique per employee+date), `RegularizationRequest`, `Holiday`
- **Overtime**: `OvertimeLog` (unique per employee+date, multiplier captured at approval, `payslipId` link at calculation; payment recorded separately)
- **Leave**: `LeaveType`, `LeaveBalance` (per year), `LeaveRequest`
- **Payroll**: `SalaryStructure` (JSON components), `EmployeeSalary`, `PayrollRun`, `Payslip` (JSON component lines)
- **Growth suite** (schema-ready, UI on roadmap): `JobOpening`, `JobApplication`, `Goal`, `Appraisal`, `Skill`, `EmployeeSkill`, `TrainingProgram`, `TrainingAssignment`, `ExpenseClaim`, `Asset`, `AssetAssignment`
- **Manufacturing**: `Contractor`, `ContractorWorker`, `SafetyIncident`, `PPEIssue`
- **Platform**: `Announcement`, `Notification`, `Document`, `AuditLog`

Key integrity choices: attendance is unique per employee+date (one row per day, upserted by punch flow); OT logs are unique per employee+date (auto-detection and manual requests cannot collide); payroll runs are unique per company+month (idempotent, refusing double runs); money uses `Decimal(12,2)`.

## 5. Multi-company path

Every business row carries `companyId` and queries scope on the session's company. The MVP ships a single active company per deployment; the schema, session (`companyId` claim) and scoping are already multi-company, so a company switcher + signup flow is an incremental feature, not a rewrite.

## 6. PWA

- `public/manifest.json` — standalone display, brand theme, maskable icons, shortcuts to Attendance / Overtime / Leave.
- `public/sw.js` — three strategies: **network-only** for `/api/*` (HR data must be fresh, offline returns a graceful 503 JSON), **network-first with cache fallback** for navigations, **cache-first** for static assets.
- `PwaRegister` registers the SW in production; the app shell captures `beforeinstallprompt` and shows an *Install app* button on mobile and desktop.
- `/attendance-app` is the **shared terminal** for employees without a phone: its own manifest (`public/attendance-app/manifest.webmanifest`, scope `/attendance-app`) and service worker, employee code + PIN sign-in, check-in and check-out in one tab. A terminal sign-in is a *punch-only* session: it is issued in a second cookie (`nupurhrms_terminal`, `loginMethod:"code"`) and `requireAuth(…, {allowCodeSession:true})` accepts it only on the self punch-card, check-in/check-out and extra-time routes; the middleware sends a code session that opens any HRMS page back to `/attendance-app`. Every punch is re-verified by the same server pipeline as any other.
- `/clock` is a separate attendance app: its own manifest (`public/clock/manifest.webmanifest`, scope `/clock`), a scoped service worker that caches nothing personal, session login with `?next=/clock`, and the punch register plus site/pass views. Punches are online-only: when the network is unavailable the worker sees "No punch recorded" and must request a correction. Camera is disabled by permissions policy; geolocation is used only when the worker presses punch/exit/return.

## 6b. Organization modules

`Company.modulesJson` records which optional modules an organization buys. The
platform administrator sets it (not the tenant); `src/lib/modules.ts` reads it
with a 30 s cache and every API of an optional module calls `requireModule`
before doing work, so a hidden menu never means a reachable API. The same flags
gate the navigation (`AppShell`) and whether a provider login may exist at all.

Provider logins use `Role.CONTRACTOR` bound to exactly
`Contractor.userId` (unique). `getFreshSession` refreshes the provider link on
every request and refuses a provider login whose provider row is gone, so
removing a provider or switching the module off cannot leave a working session.
The portal (`/api/supplier`) scopes every query by that provider id — never by a
client-supplied one — and returns no employee pay figures.

## 7. Security checklist (implemented)

- Passwords are bcrypt-hashed. A random temporary password is returned exactly once to an administrator and must be changed at first sign-in.
- JWT in httpOnly cookie; no tokens in `localStorage`.
- Every API route calls `requireAuth(roles?)`; company scoping on every query.
- Zod validation on all mutating endpoints; unknown fields rejected.
- Prisma parameterizes all SQL (no string-built queries).
- Security headers via Next config for service worker scope; secrets only from env.
- A labour-provider login is read-only and scoped to its own provider: no employee pay, no other provider, no other module. Its APIs and the middleware both enforce that.
- Terminal PINs are bcrypt-hashed, never returned by a read API, and issued only by an administrator; a wrong PIN and an unknown employee code produce the same response, and both are throttled. Resetting a forgotten PIN needs an HR-confirmed single-use slip, and setting it bumps `tokenVersion` so any open session on the device ends immediately.

## 8. Deployment topologies

1. **Zero-setup demo** — `npm run demo` uses a local MySQL (default `mysql://root:root@127.0.0.1:3306/hrms_demo`), creates that database if missing, applies migrations, seeds, and runs the dev server. Ideal for trials and CI-less evaluation.
2. **Docker Compose** — app container (Next standalone output) + MySQL 8.4 with healthcheck; a one-shot migration service runs before the app; seed is explicitly optional.
3. **Vercel / managed MySQL** — set `DATABASE_URL` (`mysql://user:pass@host:3306/db`) + `SESSION_SECRET`, run `prisma migrate deploy` on each release; serverless-friendly because all state lives in the database.

Database requirements: MySQL 8.0.16+ (enforced CHECK constraints, functional indexes for the partial-unique business rules, `SELECT ... FOR SHARE` for the shared payroll-period lock, triggers for the period / attendance-lock / append-only guards), utf8mb4. Raw SQL uses the exact PascalCase table names, so it works with any `lower_case_table_names` (Windows defaults to 1, Linux to 0). Transaction-scoped named locks are rows of `HrmsLock` locked `FOR UPDATE` / `FOR SHARE` (see `src/lib/db-lock.ts`).
4. **Self-host** — the Docker image runs anywhere; put any reverse proxy in front.

## 9. Scaling notes

- The API is stateless: scale horizontally behind a load balancer; sessions need no sticky routing.
- Hot paths (attendance list, reports) are indexed on `companyId + date` and `employeeId + date`.
- Rule engines are pure CPU work over small arrays — payroll for thousands of employees is a bounded batch; move the run endpoint to a queue/worker when you outgrow it.
- `AuditLog` is append-only by design — ship it to cold storage on a schedule.
