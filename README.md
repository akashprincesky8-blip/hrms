<div align="center">

# NupurHRMS

**A modern, installable (PWA) HR platform built for every industry — office, retail, services and the factory floor.**

Geo-fenced attendance · Manufacturing-grade overtime engine · Late-arrival policy engine · Shifts & roster · Leave · Payroll · Reports

[![CI](https://github.com/akashprincesky8-blip/hrms/actions/workflows/ci.yml/badge.svg)](./.github/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
![Next.js](https://img.shields.io/badge/Next.js-15-black)
![Prisma](https://img.shields.io/badge/Prisma-6-2D3748)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6)

</div>

---

## Why NupurHRMS

Most HR software is built for offices first and factories later. **NupurHRMS starts from the factory floor** and works everywhere else too:

- **Overtime that actually works** — OT is auto-detected from punch data, rounded, capped (daily / weekly / monthly) and paid at the right multiplier: weekday, week-off, holiday or night shift. Pre-approval flows and per-employee OT ledgers included.
- **Late arrivals handled with policy, not punishment** — grace periods, late-mark counting, automatic half-day LOP after N late marks, per-minute or per-mark deductions and HR escalation — all configurable, all auditable.
- **Shift-aware everything** — general, morning, afternoon and overnight (night) shifts with per-shift grace, OT premium and roster assignments.
- **One product, any industry** — India statutory presets (PF / ESI / PT / TDS, Factories-Act-style OT rules) ship built-in; a fully configurable rules engine supports any country or policy.
- **Installable PWA** — employees punch in from their phone (with geo-fence validation), work offline-friendly, and get the app on their home screen. No app store needed.

## Feature highlights (MVP, working today)

| Area | What you get |
| --- | --- |
| **Attendance** | Check-in / check-out from the PWA with geo-coordinates, auto late detection against the shift + grace period, early-leave tracking, worked-minutes computation, regularization requests with approval |
| **Overtime** | Auto-detection beyond shift hours, minimum OT block + rounding, weekday/week-off/holiday/night multipliers, daily-weekly-monthly caps, pre-approval queue, OT ledger per employee, OT line item in payslips |
| **Shifts & roster** | Shift types (incl. overnight), roster assignments with history, shift-aware attendance computation, shift swap data model |
| **Leave** | Leave types (CL/EL/SL/Comp-off…), yearly balances with carry-forward, apply → approve flow, attendance auto-marked ON_LEAVE |
| **Payroll** | Monthly payroll run: salary structure components, OT pay at the applied multiplier, late-arrival deductions, LOP, India statutory deductions (PF, ESI, PT, TDS estimate) or global mode, payslip viewer |
| **Employees** | Full master data: org (departments, designations, locations), statutory IDs (PAN/UAN/PF/ESI), bank details, employment types, login accounts, profile viewer, status management with soft-exit (history preserved), CSV export |
| **Reports** | Attendance summary, late-arrival analysis, overtime analysis — per employee, per month, CSV export |
| **Dashboard** | Today's present / late / leave / absent counts, 14-day attendance trend, OT hours, pending approvals with one-click review, announcements, next holiday |
| **Admin console** | Settings for company profile, week-off, OT engine, late engine; manage departments, designations, holiday calendar and dashboard announcements; payslip print / save-as-PDF; payroll & employee CSV export |
| **Platform** | Role-based access (Admin / HR / Manager / Employee), JWT sessions in httpOnly cookies, login rate limiting (10 attempts / 5 min), route-level error boundary + 404, audit-log data model, multi-company data model, Docker + CI |

## Quick start

### Option 1 — Zero-setup demo (recommended)

Boots an embedded PostgreSQL, seeds a demo manufacturing company with 12 employees and 30 days of realistic attendance, and starts the app:

```bash
npm install
npm run demo
```

### Option 2 — Docker

```bash
docker compose up --build
# first run only: create schema + demo data
docker compose exec app npx prisma db push
docker compose exec app npx prisma db seed
```

### Option 3 — Manual

```bash
npm install
cp .env.example .env        # set DATABASE_URL + SESSION_SECRET
npm run db:push             # create schema
npm run db:seed             # optional: demo data
npm run dev
```

### Demo accounts (after seeding)

| Role | Email | Password |
| --- | --- | --- |
| Admin | `admin@nupurhrms.dev` | `Admin@123` |
| HR | `hr@nupurhrms.dev` | `Hr@123` |
| Manager (Line Supervisor) | `manager@nupurhrms.dev` | `Manager@123` |
| Employee (Plant worker) | `worker1@nupurhrms.dev` | `Worker@123` |

## The rule engines

NupurHRMS separates HR policy from code. Every company gets its own JSON rule sets, editable from **Settings** (validated with Zod):

```jsonc
// OvertimeRules — the factory-floor OT engine
{
  "enabled": true,
  "minMinutesPerBlock": 30,     // OT below this is discarded
  "roundingMinutes": 15,        // 47 min → 45 min
  "weekdayMultiplier": 1.5,     // time-and-a-half
  "weekOffMultiplier": 2,       // double time
  "holidayMultiplier": 2,       // holiday work
  "nightShiftExtra": 0.1,       // night-shift premium
  "dailyCapHours": 4,           // Factories-Act-friendly caps
  "weeklyCapHours": 14,
  "monthlyCapHours": 50,
  "requirePreApproval": false,  // or route every OT through approval
  "autoDetectFromAttendance": true
}
```

```jsonc
// LateRules — late-arrival policy engine
{
  "graceMinutes": 10,             // no penalty within grace
  "lateMarksBeforeHalfDay": 3,    // 3rd late mark → half-day LOP
  "deductionType": "NONE",        // NONE | PER_MINUTE | LATE_MARK | HALF_DAY
  "perMinuteAmount": 0,
  "lateMarkAmount": 100,
  "escalationAfterCount": 5,      // flag to HR after N marks
  "allowRegularization": true
}
```

The engines are pure functions ([`src/lib/rules.ts`](./src/lib/rules.ts)) covered by unit tests, so policy math is provable, not buried in UI code.

## Tech stack

- **Next.js 15** (App Router, TypeScript strict) — one codebase for UI + API
- **Prisma 6** + **PostgreSQL** — 35+ models covering the full HRMS vision
- **Tailwind CSS** + lucide-react — clean, responsive UI
- **jose** (JWT sessions) + **bcryptjs** + **Zod** — secure auth & validation
- **PWA** — web manifest, service worker (offline shell, smart caching), install prompts
- **Vitest** — unit tests for the rule engines; **GitHub Actions** CI

## Project structure

```
├── prisma/schema.prisma      # full-vision data model (35+ models)
├── prisma/seed.ts            # demo manufacturing company + 30 days data
├── scripts/demo.mjs          # zero-setup demo (embedded PostgreSQL)
├── src/lib/rules.ts          # Overtime / LateArrival / Payroll engines
├── src/lib/attendance.ts     # shift resolution, punch computation, geo-fence
├── src/app/api/**            # REST route handlers (auth, employees, attendance,
│                             #   overtime, shifts, leave, payroll, reports…)
├── src/app/(app)/**          # dashboard + module pages (role-aware shell)
├── src/components/**         # UI kit, app shell, PWA registration
├── public/                   # PWA manifest, service worker, icons
├── docs/                     # architecture, modules, roadmap, API, deployment
└── .github/workflows/ci.yml  # typecheck + tests + build
```

## Module matrix

- ✅ **Implemented (MVP)** — Auth & RBAC, Employees, Attendance (late + geo), Overtime engine, Shifts & roster, Leave, Payroll, Reports, Dashboard, Settings & rule engines, PWA
- 🔜 **On the roadmap** (data model already in `schema.prisma`) — Recruitment, Performance (goals/KRA/appraisals), Skills matrix & training, Expense claims, Asset management, Contractor labour compliance, Safety (incidents/PPE), Announcements & notifications, Documents with expiry alerts, Multi-company UI, Hindi localization, biometric device sync, WhatsApp notifications, offline punch queue

Full details: [docs/MODULES.md](./docs/MODULES.md) · Phased plan: [docs/ROADMAP.md](./docs/ROADMAP.md)

## Documentation

| Doc | Contents |
| --- | --- |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | System design, auth flow, rule-engine design, data model, security |
| [docs/MODULES.md](./docs/MODULES.md) | Feature specification for every module (implemented + planned) |
| [docs/ROADMAP.md](./docs/ROADMAP.md) | Phased delivery plan with acceptance criteria |
| [docs/API.md](./docs/API.md) | REST endpoint reference |
| [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md) | Demo, Docker, Vercel, self-host, production checklist |
| [CONTRIBUTING.md](./CONTRIBUTING.md) | Dev setup and conventions |

## License

[MIT](./LICENSE) — free to use, modify and build your business on.
