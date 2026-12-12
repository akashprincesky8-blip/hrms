# Nypun HRMS — Roadmap

Status legend: ✅ shipped in MVP · 🚧 next · 🔮 later

## Phase 0 — Foundation ✅ (shipped)

- Next.js 15 + Prisma 6 + PostgreSQL, TypeScript strict
- Full-vision data model (35+ models) covering every planned module
- Auth & RBAC (Admin / HR / Manager / Employee) with edge middleware
- PWA: manifest, installable icons, public static-asset caching (authenticated pages are intentionally network-only)
- Zero-setup demo (`npm run demo` with embedded PostgreSQL), Docker Compose, GitHub Actions CI
- Unit tests for the rule engines

## Phase 1 — Core HR operations ✅ (shipped)

- Employees master data + org structure + statutory fields
- Attendance: geo punch-in, late engine, regularization with approval
- Overtime engine: auto-detection, multipliers, caps, approvals, ledger
- Shifts & roster: shift types incl. overnight, assignments
- Leave: types, balances, apply/approve, attendance auto-marking
- Payroll: structures, monthly runs, OT pay, late deductions, LOP, India statutory / global presets, payslip viewer
- Reports: attendance / late / overtime analytics + CSV export
- Dashboard with trend and approval queues

**Acceptance criteria met:** an employee can punch from the PWA, a supervisor can approve OT/leave/regularization, HR can run a compliant payroll month and export reports — with every policy number configurable in Settings.

## Phase 2 — People growth suite 🚧 (schema ready)

1. **Recruitment**: job openings UI, kanban pipeline, interview feedback, offer → employee conversion
2. **Performance**: goals/KRAs, appraisal cycle wizard, self + manager ratings, reports
3. **Skills matrix UI**: skill catalogue, employee skill levels, gap analysis per department, certification expiry alerts
4. **Training**: program catalogue, assignment bulk-actions, completion tracking, mandatory-training compliance report
5. **Expenses & assets**: claim submit/approve, advance recovery hook into payroll, asset register
6. **Notifications**: in-app bell, email dispatch, digest scheduling

**Acceptance criteria:** run a complete hire-to-appraise lifecycle without touching the database.

## Phase 3 — Factory floor depth 🚧 (kiosk & extra time shipped)

1. **Office face kiosk ✅**: one shared phone at the door, face check-in **and** checkout on the same screen, device-key auth, self-enrolment with consent, optional passkeys, opt-in buddy verification, HR enrolment board. No vendor SDK and no biometric hardware. A vendor-device import adapter (ZKTeco/Realtime) remains open for sites that already bought hardware
2. **Offline punch queue**: service-worker background sync for dead-zone factory areas, conflict resolution rules
3. **Roster planner**: weekly grid, A/B/C auto-rotation, night-shift allowance automation, shift-swap approvals
4. **Contractor labour compliance**: contractor worker attendance, licence/compliance expiry alerts, wage register export
5. **Safety suite UI**: incident reporting flow, PPE issue/return, safety training compliance, incident analytics
6. **Advanced payroll**: payslip PDF + email, bank advice files, arrears, F&F settlement, salary revisions

**Acceptance criteria:** a 500-worker plant runs a month — biometric + PWA punches merged, OT within statutory caps, contractor compliance current — in under an hour of HR time.

## Phase 4 — Scale & ecosystem 🔮

1. **Multi-company**: company switcher, self-serve company signup, per-company branding
2. **Globalization**: currency + locale per company, configurable statutory packs beyond India, Hindi UI localization, RTL support
3. **Integrations**: WhatsApp notifications, calendar sync, accounting export (Tally/CSV), SSO (Google Workspace / Microsoft Entra), open REST API + API keys for device vendors
4. **Platform hardening**: 2FA, password reset flow, background job queue for payroll/notifications, S3-compatible document storage, audit-log export
5. **Mobile polish**: push notifications, biometric app unlock, dark mode

**Acceptance criteria:** two companies, two countries and two languages on one deployment with no code changes.

## Versioning intent

- `0.1.x` — MVP (current): core HR + factory-floor engines
- `0.2` — Phase 2 (growth suite)
- `0.3` — Phase 3 (factory depth)
- `1.0` — Phase 4 complete: multi-company, global, integration-ready
