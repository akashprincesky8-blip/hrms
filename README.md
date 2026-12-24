<div align="center">

# Nypun HRMS

**A modern, installable (PWA) HR platform built for every industry — office, retail, services and the factory floor.**

Geo-fenced attendance · Manufacturing-grade overtime engine · Late-arrival policy engine · Shifts & roster · Leave · Payroll · Reports · **Nypun AI (GLM-powered)**

[![CI](https://github.com/akashprincesky8-blip/hrms/actions/workflows/ci.yml/badge.svg)](./.github/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
![Next.js](https://img.shields.io/badge/Next.js-15-black)
![Prisma](https://img.shields.io/badge/Prisma-6-2D3748)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6)

</div>

---

## Payroll upgrade notice

Read the [payroll operating guide](docs/PAYROLL_RULES.md) before upgrading. Apply migrations, reconcile legacy runs and verify all statutory assumptions before real payments. Payroll screens and salary data are restricted to HR/Admin.

## Why Nypun HRMS

Most HR software is built for offices first and factories later. **Nypun HRMS starts from the factory floor** and works everywhere else too:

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
| **Contractors** | Provider master, monthly worker assignments, attendance and pay register, CSV |
| **Payroll** | Monthly payroll run: salary structure components, OT pay at the applied multiplier, late-arrival deductions, LOP, India statutory deductions (PF, ESI, PT, TDS estimate) or global mode, HR/Admin payslip viewer, independent approval, payment records and Tally journal XML |
| **Invoices & Tally** | GST sales invoicing with server-computed totals (proportional discount allocation, CGST+SGST vs IGST by GSTIN state, rupee round-off), GST tax-invoice PDF with amount in words, client ledger masters, Tally Prime 2.0/2.1 + ERP 9 XML exports and direct push to the Tally XML/HTTP server with SSRF-safe connection handling (see [docs/INTEGRATIONS.md](./docs/INTEGRATIONS.md)) |
| **Employees** | Full master data: org (departments, designations, locations), statutory IDs (PAN/UAN/PF/ESI), bank details, employment types, login accounts, profile viewer, status management with soft-exit (history preserved), CSV export |
| **Reports** | Attendance summary, late-arrival analysis, overtime analysis — per employee, per month, CSV export. **Report builder**: ad-hoc and saved reports over whitelisted datasets, always scoped to the runner's permissions, scheduled delivery as per-recipient snapshots |
| **Control tower** | Live management tiles (workforce, attendance, approvals, payroll, PF/ESI/PT returns, compliance and expiries) per plant |
| **People operations** | Recruitment (requisition → offer → employee), performance cycles, training & skills with certificate expiry, assets, disciplinary cases, letters from templates, encrypted documents, resignation & exit, full & final |
| **Pay operations** | Increments, salary holds, leave encashment, insurance & benefits, canteen, tax declarations, TDS register and Form 16, statutory rules and PF ECR / ESI / PT returns (whole company or per establishment) |
| **Plant & safety** | Visitor and vehicle passes, safety incident register, client sites and gate passes, punch machines, face kiosk and code + PIN terminal |
| **Approvals & scheduler** | Configurable multi-step approval policies with delegation and SLA escalation; cron-driven jobs for reminders, device health, expiry alerts, approval SLA, scheduled reports, leave year end and comp-off expiry ([docs/SCHEDULER.md](./docs/SCHEDULER.md)) |
| **Dashboard** | Today's present / late / leave / absent counts, 14-day attendance trend, OT hours, pending approvals with one-click review, announcements, next holiday |
| **Admin console** | Settings for company profile, week-off, OT engine, late engine; manage departments, designations, holiday calendar and dashboard announcements; payslip print / save-as-PDF; payroll & employee CSV export |
| **Platform** | Role-based access (Admin / HR / Manager / Employee), JWT sessions in httpOnly cookies, login rate limiting (10 attempts / 5 min), route-level error boundary + 404, audit-log data model, multi-company data model, Docker + CI |
| **Nypun AI** | GLM-powered assistant grounded in your live HRMS data — in-app HR chat, announcement drafting, report insights (see below) |

## Nypun AI — your HR brain 🤖

Nypun HRMS ships an AI layer powered by **GLM** (via the `z-ai-web-dev-sdk`, backend-only). The design principle: **the model never guesses — it answers from data the server pulls out of your own database**, scoped to the caller's role.

| Feature | Who | Where | What it does |
| --- | --- | --- | --- |
| **Nypun AI assistant** | Everyone | Floating chat on every page | Ask questions in English, Hindi or Hinglish. Employees get answers from their own attendance, leave balances and worked hours; Admin / HR / Managers also get company-wide headcount, today's attendance, pending approvals, OT hours, departments and announcements. Unrelated questions are politely redirected. |
| **Announcement writer** | Admin / HR | Settings → Announcements → New | Type rough key points, pick a tone (formal / friendly / urgent / celebratory), and Nypun AI drafts a polished title + body into the form. **Publishing stays manual** — a human always signs off what goes to every dashboard. |
| **Report insights** | Admin / HR / Manager | Reports page | One click turns the monthly attendance / late / overtime table into a narrative: summary with real numbers, notable trends, three specific recommendations and next-month watch-outs. Rows are recomputed server-side with the same rule engine the table uses, so the AI only sees verified figures. |

**Guardrails built in**

- Role-scoped data snapshots — an employee's chat can never see another employee's data.
- Per-user rate limits (assistant 10/min, announcements 5/min, insights 6/min) with `429` + `Retry-After`.
- 45–60s hard timeouts, structured-JSON validation for drafts, graceful 503 messages when the AI service is unavailable.
- Zod-validated payloads on every endpoint; answers are capped (~120 words) and instructed to never invent numbers.

**Enabling the AI features**

The AI layer is optional — everything else works without it. To enable it, provide GLM API credentials to the server (the SDK picks them up from its config — see `z-ai-web-dev-sdk` docs for `ZAI.create()` configuration). If no credentials are configured, the AI buttons show a friendly "temporarily unavailable" message instead of breaking the app.

## Quick start

### Option 1 — Zero-setup demo (recommended)

Uses a local **MySQL 8.0.16+** server (default `mysql://root:root@127.0.0.1:3306/hrms_demo`, override with `DATABASE_URL`): creates the `hrms_demo` database if it is missing, applies the migrations, seeds a demo manufacturing company with 12 employees and attendance from the start of the previous month (so a full payroll month is ready to run), and starts the app:

```bash
npm ci
npm run demo              # dev server
npm run demo -- --prod    # production build + `next start` (faster pages; random per-run session secret)
```

**Step-by-step Hinglish tutorial** (16 min, 15 chapters in setup order —
company setup → rules → shifts → employees → employee mobile → attendance →
leave → overtime → payroll → reports → invoices → Tally → users → platform
admin): [`NypunHRMS-Tutorial/`](NypunHRMS-Tutorial/) has one file per chapter
and `00-Full-Tutorial-Hinglish.mp4` with chapter markers and an `.srt`.

A short (2-minute) narrated Hinglish overview is in
[`NypunHRMS-Hinglish-Walkthrough.mp4`](NypunHRMS-Hinglish-Walkthrough.mp4)
(subtitles: `.srt` next to it), the platform-administrator console in
[`NypunHRMS-Platform-Admin-Hinglish.mp4`](NypunHRMS-Platform-Admin-Hinglish.mp4),
and a 20-second teaser in [`NypunHRMS-Teaser.mp4`](NypunHRMS-Teaser.mp4).
Music in the tutorial and teaser: Sascha Ende, ende.app (CC BY 4.0).

### Option 2 — Docker

```bash
printf 'SESSION_SECRET=%s\nMYSQL_PASSWORD=%s\nMYSQL_ROOT_PASSWORD=%s\n' "$(openssl rand -base64 48)" "$(openssl rand -hex 24)" "$(openssl rand -hex 24)" > .env   # hex: the password goes into DATABASE_URL unencoded
docker compose up --build
# optional demo data for a throwaway evaluation stack only (never real data);
# the container runs NODE_ENV=production, so the seed needs ALLOW_DEMO_SEED:
docker compose run --rm -e ALLOW_DEMO_SEED=true migrate npx prisma db seed
```

### Option 3 — Manual

```bash
npm ci
cp .env.example .env        # set DATABASE_URL (mysql://user:pass@host:3306/db) + a unique SESSION_SECRET
npm run db:deploy           # apply committed migrations (required for payroll guards)
npm run db:seed             # optional demo data; never seed production
npm run dev
```

### Demo accounts (after seeding)

| Role | Email | Password |
| --- | --- | --- |
| Admin | `admin@nypunhrms.dev` | `Admin@123` |
| HR | `hr@nypunhrms.dev` | `Hr@123` |
| Manager (Line Supervisor) | `manager@nypunhrms.dev` | `Manager@123` |
| Employee (Plant worker) | `worker1@nypunhrms.dev` | `Worker@123` |

## The rule engines

Nypun HRMS separates HR policy from code. Every company gets its own JSON rule sets, editable from **Settings** (validated with Zod):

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
- **Prisma 6** + **MySQL 8.0.16+** (utf8mb4; CHECK constraints, functional indexes, `FOR SHARE` locks and triggers guard payroll integrity) — the full HRMS data model
- **Tailwind CSS** + lucide-react — clean, responsive UI
- **jose** (JWT sessions) + **bcryptjs** + **Zod** — secure auth & validation
- **GLM** via `z-ai-web-dev-sdk` (server-side only) — the Nypun AI assistant, announcement writer and report insights
- **PWA** — web manifest, install prompts, and static-asset caching without persisting authenticated HR data
- **Vitest** — regression tests for rule engines, timezone/payroll math, billing, Tally XML and SSRF guards (`npm test`)
- **Playwright** — E2E coverage for auth flows, pages, invoice → Tally workflow, API authorization and RBAC (`npm run test:e2e`, zero-setup via the demo webServer)
- **GitHub Actions** CI

## Project structure

```
├── prisma/schema.prisma      # full-vision data model (71 models)
├── prisma/seed.ts            # demo manufacturing company + attendance since last month
├── scripts/demo.mjs          # zero-setup demo (local MySQL, database hrms_demo)
├── src/lib/rules.ts          # Overtime / LateArrival / Payroll engines
├── src/lib/attendance.ts     # shift resolution, punch computation, geo-fence
├── src/lib/ai.ts             # Nypun AI helper: shared GLM client, timeouts, prompt builders
├── src/lib/reports.ts        # shared monthly report aggregation (Reports page + AI insights)
├── src/app/api/**            # REST route handlers (auth, employees, attendance,
│                             #   overtime, shifts, leave, payroll, reports, ai/**…)
├── src/app/(app)/**          # dashboard + module pages (role-aware shell)
├── src/components/**         # UI kit, app shell, PWA registration
├── public/                   # PWA manifest, service worker, icons
├── docs/                     # architecture, modules, roadmap, API, deployment
└── .github/workflows/ci.yml  # audit, lint, typecheck, tests + coverage, migration drift, build, E2E, Docker image
```

## Module matrix

- ✅ **Implemented** — Auth & RBAC with per-company permission overrides, Platform administration (multi-organization), Employees & org chart, Attendance (late + geo, attendance lock, corrections, punch machines, shared code/PIN terminal, face kiosk with server-side matching, passkeys), Overtime engine & extra-hour requests, Shifts & roster, Leave (monthly accrual, sandwich rule, comp-off credits, encashment), Payroll (PF/ESI/PT/TDS, compensation versions, increments, salary holds, Tally journals), Statutory rules & PF/ESI/PT returns, Tax declarations / TDS register / Form 16, Full & final settlement with gratuity, **Invoices & Tally ERP integration**, Contractors & labour providers, Field operations, Visitors & vehicles, Safety incidents, Recruitment, Performance, Training & skills, Assets, Disciplinary, Letters, Insurance & benefits, Canteen, Expense claims & finance, Documents & expiry alerts, Approvals engine, Announcements & notifications, HR tasks, Reports & report builder, Control tower, Scheduler jobs, Dashboard, Settings & rule engines, PWA
- 🔜 **On the roadmap** — PPE stock, Hindi localization, biometric device sync, WhatsApp notifications, offline punch queue

Full details: [docs/MODULES.md](./docs/MODULES.md) · Phased plan: [docs/ROADMAP.md](./docs/ROADMAP.md)

## Documentation

| Doc | Contents |
| --- | --- |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | System design, auth flow, rule-engine design, data model, security |
| [docs/MODULES.md](./docs/MODULES.md) | Feature specification for every module (implemented + planned) |
| [docs/ROADMAP.md](./docs/ROADMAP.md) | Phased delivery plan with acceptance criteria |
| [docs/API.md](./docs/API.md) | REST endpoint reference |
| [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md) | Demo, Docker, Vercel, self-host, production checklist |
| [docs/INTEGRATIONS.md](./docs/INTEGRATIONS.md) | Tally ERP connection, GST invoicing workflow, XML formats, safety model |
| [docs/PAYROLL_RULES.md](./docs/PAYROLL_RULES.md) | Attendance and payroll operating guide, behaviour notes and compliance boundary |
| [docs/STATUTORY_FILES.md](./docs/STATUTORY_FILES.md) | PF ECR, ESI, PT and LWF return files |
| [docs/SCHEDULER.md](./docs/SCHEDULER.md) | Scheduled jobs, `/api/cron/run`, `CRON_SECRET` |
| [docs/DEVICES.md](./docs/DEVICES.md) | Punch machines, face kiosk and shared terminal |
| [docs/PLATFORM_ADMIN.md](./docs/PLATFORM_ADMIN.md) | Platform administration (organizations, modules) |
| [CONTRIBUTING.md](./CONTRIBUTING.md) | Dev setup and conventions |

## License

[MIT](./LICENSE) — free to use, modify and build your business on.
