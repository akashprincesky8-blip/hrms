# Nypun HRMS — Module Specification

Legend: ✅ implemented in the MVP · 🔜 schema-ready, UI/flow on the roadmap

## 1. Authentication & Roles ✅

- Email + password sign-in, JWT session in httpOnly cookie (7 days)
- Roles: ADMIN, HR, MANAGER, EMPLOYEE — enforced on pages (middleware) and APIs
- Demo/seed accounts; deactivation takes effect immediately
- 🔜 Password reset via email, SSO (Google/Microsoft), 2FA, API keys for device integrations

## 2. Employee Management ✅

- Master data: code, name, contact, DOB, joining date, gender, employment type (PERMANENT / CONTRACT / INTERN / TRAINEE)
- Org mapping: department (tree), designation (level), location/site, manager (reporting line), default shift
- Statutory & bank fields: PAN, UAN, PF, ESI, bank account/IFSC
- Login accounts created by HR (one-time random password, employee role; admins can promote roles)
- Search + department filters, edit flows
- 🔜 Employee self-service profile, org chart view, document vault with expiry alerts, offboarding/exit workflow

## 3. Attendance ✅ (core differentiator)

- PWA check-in / check-out with geo-coordinates captured
- **Geo-fence validation** per location (radius in meters) — punches outside the fence are flagged in notes (hard-block configurable later)
- Shift resolution: roster → employee default → company first shift
- **Late arrival detection** against shift start + grace period; monthly late-mark counting and HR escalation flags
- Early-leave minutes, worked-minutes, half-day status when work < half the shift
- **Regularization**: employee submits date + times + reason; employees can see request status and ADMIN/HR can approve or reject pending requests on Attendance. Approval recomputes late/OT/status and marks attendance regularized. Approved leave (including half-day) and paid overtime must be resolved before approval; payroll-locked periods cannot be changed.
- The punch card shows the signed-in employee’s own company-local day, independent of the selected records month, and offers checkout for an eligible open overnight punch.
- Manual sources supported in the data model (BIOMETRIC / MANUAL) for device integrations
- 🔜 Biometric device sync (ZKTeco etc.), offline punch queue in the PWA, selfie punch, shift-based weekly-off calendars

## 4. Overtime ✅ (core differentiator)

- **Auto-detection** from punch data when worked minutes exceed the scheduled shift (minus caps/rounding)
- Manual **OT requests** in advance (date, planned minutes, reason) with approval queue
- Multipliers by category: weekday / week-off / holiday; **night-shift premium** on top
- Caps: daily, weekly, monthly (per employee usage ledger shown in UI)
- Minimum OT block + rounding (discard < 30 min, round to 15)
- `requirePreApproval` mode: OT is only payable after explicit approval
- OT ledger per employee per month; OT links to payslips when calculated; payment is recorded separately
- **Late-arrival extra time (shipped)**: when the shift has closed and an employee is still working, the employee requests the extra minutes and an independent approver decides. Approved minutes split into payable OT (upserted into the normal `OvertimeLog` ledger with the applicable multiplier) and compensatory off; the requester can never approve their own request, and payroll-locked months are refused
- 🔜 OT budget per department, planned-vs-actual variance reports, mass-approval, shift-plan-linked OT forecasting

## 5. Shifts & Roster ✅

- Shift types with start/end (overnight supported), grace minutes, break minutes, working days/week, night flag, colour coding
- Roster assignment with effective dates (previous assignment auto-closed)
- Shift-aware attendance computation everywhere
- Shift swap request data model
- 🔜 Weekly/monthly roster planner grid, auto-rotation patterns (A/B/C), swap approval flow UI, night-shift allowance payouts

## 6. Leave ✅

- Leave types: quota, accrual, carry-forward (with cap), encashability, document requirement, paid/unpaid
- Yearly balances per employee: entitled / carried forward / used / pending
- Apply (date range, half-day) → balance guard → approval → balance movement (pending → used)
- Approved leave auto-marks attendance `ON_LEAVE` across the range
- Accrual mode per leave type: ANNUAL (quota from the start of the year) or MONTHLY (credited as months complete); optional sandwich rule (week-offs and holidays between leave days count as leave). Both are shown in Settings > Leave types
- Company and plant holiday calendars; leave encashment; comp-off credits from approved extra time, lapsing after the company's expiry days (`comp-off-expiry` job); year-end carry-forward (`leave-year-end` job)
- 🔜 Delegation during absence

## 7. Payroll — [operating rules and limitations](PAYROLL_RULES.md)

- Salary structures: JSON components (FIXED or PERCENT_OF_BASIC earnings/deductions) + basic amount per employee
- Monthly calculation for employees employed during the period; independent admin approval and separate payment reference:
  - Attendance aggregation: present / absent / half-days → LOP
  - **OT pay** at each log's captured multiplier
  - **Late-arrival deductions** via the policy engine (incl. automatic half-day trigger)
  - **India statutory estimates (not legally verified)**: PF (12% up to ₹15,000 wage ceiling), ESI (0.75% up to ₹21,000 gross), Professional Tax slabs, TDS estimate (new-regime-style slabs, standard deduction)
  - **Global preset**: no statutory lines; fully rule-driven
- Payslip viewer with component-wise breakdown; runs are idempotent per month and totals are stored on the run
- 🔜 Payslip PDF export & email, arrears and bonus/ad-hoc payments, full-and-final settlement, mid-month salary revisions, bank advice file (CSV for bank upload)

## 8. Reports & Analytics ✅

- Attendance summary per employee (present/absent/leave/half-days/late marks/OT hours/worked hours)
- Late-arrival analysis (marks, total minutes, half-day triggers, escalations)
- Overtime analysis (total/approved minutes, breakdown by OT type)
- Month picker + CSV export for any report
- Report builder with saved and scheduled reports (snapshots per recipient) — see section 17
- 🔜 Department-wise heatmaps, OT cost projection, late-punctuality trends

## 9. Dashboard ✅

- Today's workforce snapshot: present / late / on leave / absent (+ holiday awareness)
- Personal punch card (in/out times, worked, OT)
- 14-day trend (present % and late counts)
- OT hours this month; pending approvals for approvers; announcements; next holiday
- 🔜 Role-specific widgets, notification center, quick-approve from dashboard

## 10. Recruitment ✅

- Requisition (manager or HR, with a reason, through the approval engine) → opening (only against an approved requisition, positions capped by its headcount) → candidates (deduplicated by email and phone) → interview rounds with feedback → offer (approval, offer letter) → conversion of the accepted offer into an employee
- 🔜 Public careers page

## 11. Performance ✅

- Goals/KRAs with weightage and progress; appraisal cycles (draft → goal setting → reviews → calibration → closed) on one 0-100 scale with company-defined weightage and rating slabs; increment recommendation from the final rating
- A draft cycle with no appraisals can be deleted (with a confirmation)
- 🔜 360° feedback, PIP tracking

## 12. Skills Matrix & Training ✅

- Skill catalogue with target levels; employee skill levels with certification **expiry**
- Training programmes (mandatory flag for plant inductions), scheduled sessions, manager nominations (approval), assignments, attendance results and certificate history with expiry
- Expiry alerts for certificates and skills (see Expiry alerts below)
- 🔜 Training-cost tracking, machine coverage matrix

## 13. Expenses, advances, petty cash & exit ✅ (see [operating rules](PAYROLL_RULES.md))

- Expense claims (category, amount, approval, completed-payment reference) and paid salary advances with a scheduled instalment ledger recovered from the current or future month's payroll
- Petty cash vouchers with a signed ledger, independent review and a negative-balance guard
- Full-and-final exit: handover checklist, payables entered only after the final month's payroll is paid, automatic deduction of unscheduled advance balances, independent review, payment record and handover/settlement PDFs
- Asset issue/return with condition; clearance refuses an outstanding asset return
- **Gratuity (shipped)**: computed from verified joining/leaving dates and the verified monthly basic (+DA) — five-year continuous-service test (4 y + 240 days counts), 15/26 of wages per completed year, ₹20,00,000 statutory ceiling. The figure and its basis are shown to the reviewer and stored on the settlement; a higher amount is refused
- 🔜 Receipt/OCR intake, bank transfer initiation, asset registers with warranty expiry

## 14. Manufacturing Suite — partial

Monthly contractor employee linking, payroll/attendance register and CSV are available under Contractors. Legacy badges and safety/PPE data remain separate.

**The module is opt-in per organization.** The platform administrator decides
whether an organization has labour providers at all (Settings are not involved;
see [Platform administration](PLATFORM_ADMIN.md)). Off means off: no Contractors
menu, and the contractor APIs refuse. Turning it off also removes provider
logins.

**Provider portal (shipped).** HR creates one login per provider. The provider
signs in at `/login` and lands on `/supplier`, which shows only its own workers:
the monthly roster, day-wise in/out/worked/OT and its own supplier invoice. It
never sees employee salary, other providers or another company. Disabling or
removing the login, resetting the password or switching the module off ends an
open portal immediately.

- Contractor management: licence numbers, compliance metadata (expiry tracking)
- Contractor worker register (badge numbers, trades, ID proofs)
- Supplier invoices per provider and month (taxable/GST/other split, unique provider invoice number, PDF) with independent administrator review that reconciles every rostered worker to that month's payslip and stores the reconciliation
- Safety incidents: see the Safety module below
- PPE issue register with return due dates
- 🔜 Statutory contract-labour returns (Form XIII/register), compliance expiry alerts, incident analytics, PPE stock levels, accounts-payable ageing and TDS on contractor bills

## 15. Attendance devices, field work and PWA ✅ (partial)

- Dedicated installable attendance app at `/clock` (own manifest, scoped service worker, session login, viewport/safe-area handling) hosting the punch register and site/pass views
- Online-only punching. Offline punches are **not** queued: the worker is told no punch was recorded and must request a correction. No offline cache of personal data
- Client sites with assignment-specific GPS: an authorised daily assignment replaces the company fence for that day; accuracy must be inside the radius and the distance is stored for both punches
- Gate passes with paid/unpaid decision (official duty always paid), exit/return GPS checks, one open pass per worker, and blocking of checkout until the pass is closed
- **Office kiosk (shipped)**: one shared phone at the door runs `/clock`; employees check in *and* out by face on that same screen. A gate can instead use two phones: register one as *IN only* (the check-in phone) and one as *OUT only* (the check-out phone) under Settings → Face attendance & devices. Each records only its own punch; a scan at the wrong phone is turned away with a pointer to the other one, and a check-out with no check-in is queued for HR review instead of inventing hours. The device holds its own key (no employee login) and no face templates: it posts the captured descriptor, the server identifies the employee (1:N match) and issues a single-use punch code, and the punch is re-verified server-side; a geofenced kiosk must send a device position no older than 2 minutes (see [API.md](API.md)). A colleague who has no smartphone is covered by the same device
- **Face attendance (shipped)**: self-enrolment with explicit consent (3–8 samples averaged server-side), per-device face requirement, configurable match threshold and minimum quality, HR-visible enrolment board and last-week match failures, and immediate revocation (employee withdraws consent or HR removes it). No photos or vectors are ever returned by a read API, and no camera frame leaves the phone
- **Passkeys (optional)**: when the presence policy sets *require passkey*, a PWA punch gathers an assertion from the phone's own fingerprint/face unlock via `GET /api/webauthn/authenticate` (challenge purpose `AUTHENTICATE`), and the office kiosk via `GET /api/punch/passkey` (purpose `KIOSK_PUNCH`) — each purpose is consumed by exactly one verification path, so an assertion minted for one flow can never satisfy the other, a session unlock, or a replayed punch. The shared terminal's code+PIN sign-in already carries its own second factor, so it is exempt from the requirement
- **Buddy verification (opt-in)**: HR/Admin/Manager can verify a coworker on the device — the verifier's own face is matched in the same flow, the operation is audited, and the resulting secret is bound to that one device/operator/employee
- **Shared terminal, code + PIN (shipped)**: employees who have no smartphone *and* no company email punch at the door with an **employee code + PIN** on `/attendance-app` — a separate installable app (own manifest and service worker) so an HR session is never left open on the shared device. HR issues resets/revokes PINs in Settings → Attendance terminal; only a bcrypt hash is stored and the PIN is shown once. The code session is *punch-only*: it can read its own punch card and check in/out, nothing else, and it lives in its own cookie so the HR user who set the device up stays signed in. Forgot a PIN? The terminal prints an attendance slip, HR confirms it at the desk, and the worker then chooses a new PIN — no SMS or email needed. Tokens are single-use, expire in 30 minutes and every confirmation is audited. New PINs are 6-8 digits (legacy 4-digit PINs still work, with a notice to get a new one); wrong PINs are limited per code and client (5 per 15 minutes) and per company (50 per 15 minutes); a terminal can bind itself to one company with its company code or a device key
- 🔜 Offline queue with signed local storage, per-device certificates, liveness/anti-spoof model

## 16. Communication & Platform 🚧

- ✅ Announcements with audience targeting (all / department / location)
- ✅ Late-escalation notifications and audit writes for payroll, approvals, settings, users, employees and invoices
- ✅ Document vault (section 17), in-app notification bell and optional web push (VAPID keys)
- 🔜 WhatsApp/e-mail dispatch, multi-company UI switcher, Hindi localization, dark mode

## 17. Further modules ✅

- **Safety incidents** (`/safety`): anyone may report a near miss, injury, property damage or hazard; investigation, corrective action and closure; for reportable incidents a record that the authority was told and the reference given. No statutory form (e.g. Factories Act Form 18) is generated.
- **Visitors & vehicles** (`/gate`): visitor invitations and walk-ins through approval, check-in within the pass window after a safety briefing, check-out; vehicle passes with optional weighbridge weights.
- **Assets** (`/assets`): register, issue and return with condition, repair, loss and disposal; recovery proposals capped by policy (never an automatic full-value deduction).
- **Disciplinary** (`/disciplinary`): case → show-cause → enquiry → proposed action (approval) → decision letter → appeal; fines follow the company's pay policy.
- **Letters** (`/letters`, Settings > Letters): plain-text templates with placeholders, issued letters stored as an immutable copy and printable. A letter whose text states pay is not shown to a viewer without pay permission. Deleting a template asks for confirmation; a template already used is deactivated instead.
- **Documents** (`/documents`): encrypted employee (and candidate / contractor) documents with verification and expiry dates.
- **Insurance & benefits** (`/benefits`) and **Canteen** (`/canteen`): plans and enrolments, meal rates and consumption, deducted through payroll within the deduction limit.
- **Tax** (`/tax`, `/tax/register`, `/tax/form16`): employee tax declarations, TDS register and Form 16.
- **Pay controls**: increments, salary holds and releases, leave encashment, full & final settlements, pay policies (compensation schedules).
- **Statutory rules and returns** (`/compliance`, `/compliance/filings`): effective-dated PF, ESI, PT, LWF and minimum-wage rules published by the company; PF ECR, ESI and PT return files, whole-company or per establishment (plant PF / ESI / PT registration), with filing and challan status.
- **Expiry alerts** (`/alerts`): documents, training certificates, skills and contractor licences that lapse, with company lead times.
- **Approvals** (`/approvals`, Settings > Approvals): configurable multi-step approval policies per module, delegation, SLA reminders and escalation.
- **Control tower** (`/control-tower`): live operating tiles (workforce, attendance, approvals, payroll and returns, compliance) for the plants the viewer may see, with a plant filter.
- **Report builder** (`/reports/builder`): ad-hoc and saved reports over whitelisted datasets, scoped to the runner's permissions, sorted over the whole result before the preview limit, CSV export and scheduled delivery.
- **Permissions** (Settings > Permissions): per-company role overrides of the permission catalogue. Keys that no code checks yet are marked "not enforced yet".
- **Scheduler** (Settings > Scheduler, [SCHEDULER.md](SCHEDULER.md)): task reminders, device health, expiry alerts, approval SLA, scheduled reports, leave year end and comp-off expiry, run by an external cron calling `/api/cron/run`.

### Payroll input history limitation

Each payroll run reads inputs from one consistent database snapshot and stores
its settings in the run totals. Salary structures, salaries, shifts and company
policies are not yet fully effective-dated: a run for a past month uses the
values configured when that run starts, not necessarily those in force during
that month. Payroll refuses a run if an employee’s configured salary effective
date is later than their first day in that payroll period; historical salaries
and mid-month changes must be resolved before retrying. Confirm all other inputs
before running payroll. Historical runs should not be
used where this limitation would misstate pay; retain external source records
until effective-dated history is implemented.
