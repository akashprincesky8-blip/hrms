# Nypun HRMS — Architecture

## 1. Overview

Nypun HRMS is a single Next.js application (App Router) that serves both the user interface and the REST API, backed by PostgreSQL through Prisma. The product is designed around three principles:

1. **Policy is data, not code.** Overtime, late-arrival and payroll behaviour live in per-company JSON rule sets, editable at runtime and validated with Zod.
2. **Factory-floor first.** Shifts, overnight rotations, geo-fenced punches, OT caps and escalation flows are first-class concepts, not plugins.
3. **One deployable unit.** The whole system runs as one Node process + one PostgreSQL database, which keeps self-hosting and Vercel-style deployments equally simple.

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
                                   PostgreSQL
```

## 2. Authentication & authorization

- **Sessions**: email + password (bcrypt hash) → signed JWT (`jose`, HS256) stored in an `httpOnly`, `sameSite=lax` cookie for 7 days. `secure` is enabled in production.
- **Edge middleware** (`src/middleware.ts`) verifies the cookie for every page route and redirects to `/login`; API routes verify again server-side (`requireAuth`) — the middleware is UX, the API check is the security boundary.
- **RBAC**: four roles — `ADMIN`, `HR`, `MANAGER`, `EMPLOYEE`.
  - Admin: everything + Settings (rule engines).
  - HR: employees, payroll runs, approvals, reports.
  - Manager: team records visible company-wide, approval queues (OT, leave, regularization).
  - Employee: own attendance/OT/leave/payslips + punch from PWA.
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

## 4. Data model (Prisma)

35+ models grouped by domain (see `prisma/schema.prisma`):

- **Tenancy & identity**: `Company`, `CompanySettings`, `User`, `Employee` (one optional `User` per employee)
- **Organization**: `Department` (self-referencing tree), `Designation`, `Location` (geo-fence radius per site)
- **Time**: `ShiftType` (incl. overnight), `ShiftAssignment`, `ShiftSwapRequest`, `AttendanceRecord` (unique per employee+date), `RegularizationRequest`, `Holiday`
- **Overtime**: `OvertimeLog` (unique per employee+date, multiplier captured at approval, `payslipId` link when paid)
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

## 7. Security checklist (implemented)

- Passwords are bcrypt-hashed. A random temporary password is returned exactly once to an administrator and must be changed at first sign-in.
- JWT in httpOnly cookie; no tokens in `localStorage`.
- Every API route calls `requireAuth(roles?)`; company scoping on every query.
- Zod validation on all mutating endpoints; unknown fields rejected.
- Prisma parameterizes all SQL (no string-built queries).
- Security headers via Next config for service worker scope; secrets only from env.

## 8. Deployment topologies

1. **Zero-setup demo** — `npm run demo` boots an embedded PostgreSQL (port 55432), applies migrations, seeds, and runs the dev server. Ideal for trials and CI-less evaluation.
2. **Docker Compose** — app container (Next standalone output) + PostgreSQL 16 with healthcheck; a one-shot migration service runs before the app; seed is explicitly optional.
3. **Vercel / managed Postgres** — set `DATABASE_URL` + `SESSION_SECRET`, run `prisma migrate deploy` on each release; serverless-friendly because all state lives in Postgres.
4. **Self-host** — the Docker image runs anywhere; put any reverse proxy in front.

## 9. Scaling notes

- The API is stateless: scale horizontally behind a load balancer; sessions need no sticky routing.
- Hot paths (attendance list, reports) are indexed on `companyId + date` and `employeeId + date`.
- Rule engines are pure CPU work over small arrays — payroll for thousands of employees is a bounded batch; move the run endpoint to a queue/worker when you outgrow it.
- `AuditLog` is append-only by design — ship it to cold storage on a schedule.
