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
- **Regularization**: employee submits date + times + reason; employees can see request status and ADMIN/HR/MANAGER can approve or reject pending requests on Attendance. Approval recomputes late/OT/status and marks attendance regularized. Approved leave (including half-day) and paid overtime must be resolved before approval; payroll-locked periods cannot be changed.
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
- OT ledger per employee per month; OT links to payslips when paid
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
- 🔜 Holiday calendar per region, leave encashment in payroll, comp-off generation from OT, delegation during absence

## 7. Payroll ✅

- Salary structures: JSON components (FIXED or PERCENT_OF_BASIC earnings/deductions) + basic amount per employee
- One-click monthly run for all active employees:
  - Attendance aggregation: present / absent / half-days → LOP
  - **OT pay** at each log's captured multiplier
  - **Late-arrival deductions** via the policy engine (incl. automatic half-day trigger)
  - **India statutory preset**: PF (12% up to ₹15,000 wage ceiling), ESI (0.75% up to ₹21,000 gross), Professional Tax slabs, TDS estimate (new-regime-style slabs, standard deduction)
  - **Global preset**: no statutory lines; fully rule-driven
- Payslip viewer with component-wise breakdown; runs are idempotent per month and totals are stored on the run
- 🔜 Payslip PDF export & email, arrears and bonus/ad-hoc payments, full-and-final settlement, salary revision history, bank advice file (CSV for bank upload)

## 8. Reports & Analytics ✅

- Attendance summary per employee (present/absent/leave/half-days/late marks/OT hours/worked hours)
- Late-arrival analysis (marks, total minutes, half-day triggers, escalations)
- Overtime analysis (total/approved minutes, breakdown by OT type)
- Month picker + CSV export for any report
- 🔜 Department-wise heatmaps, OT cost projection, late-punctuality trends, scheduled email reports

## 9. Dashboard ✅

- Today's workforce snapshot: present / late / on leave / absent (+ holiday awareness)
- Personal punch card (in/out times, worked, OT)
- 14-day trend (present % and late counts)
- OT hours this month; pending approvals for approvers; announcements; next holiday
- 🔜 Role-specific widgets, notification center, quick-approve from dashboard

## 10. Recruitment 🔜 (schema ready: `JobOpening`, `JobApplication`)

- Job postings with openings count and status; candidate pipeline stages (Applied → Screening → Interview → Offer → Hired/Rejected), ratings and notes
- 🔜 Careers page, interview scheduling, offer letters, offer-to-employee conversion

## 11. Performance 🔜 (schema ready: `Goal`, `Appraisal`)

- Goals/KRAs with weightage and progress; appraisal cycles with self/manager/final ratings
- 🔜 360° feedback, PIP tracking, calibration sheets, increment recommendation

## 12. Skills Matrix & Training 🔜 (schema ready: `Skill`, `EmployeeSkill`, `TrainingProgram`, `TrainingAssignment`)

- Skill catalogue by category (machine ops, safety, quality, IT, soft skills) with target levels
- Employee skill levels + certification dates **with expiry** (crane licences, safety certificates)
- Training programs (mandatory flag for plant inductions), assignments, due dates, scores
- 🔜 Skill-gap reports per production line, expiry alerts, training-cost tracking, multi-operator machine coverage matrix

## 13. Expenses & Assets 🔜 (schema ready: `ExpenseClaim`, `Asset`, `AssetAssignment`)

- Expense claims (category, amount, receipt, approval); asset issue/return with condition
- 🔜 Advance requests and recovery in payroll, asset registers with warranty expiry

## 14. Manufacturing Suite 🔜 (schema ready: `Contractor`, `ContractorWorker`, `SafetyIncident`, `PPEIssue`)

- Contractor management: licence numbers, compliance metadata (expiry tracking)
- Contractor worker register (badge numbers, trades, ID proofs)
- Safety incidents: type (near miss / injury / property damage / hazard), severity, corrective action, closure tracking
- PPE issue register with return due dates
- 🔜 Contractor worker attendance, compliance expiry alerts, incident analytics, PPE stock levels

## 15. Communication & Platform 🚧

- ✅ Announcements with audience targeting (all / department / location)
- ✅ Late-escalation notifications and audit writes for payroll, approvals, settings, users, employees and invoices
- 🔜 Document vault and broader event coverage
- 🔜 In-app notification bell, WhatsApp/e-mail dispatch, push notifications via service worker, multi-company UI switcher, Hindi localization, dark mode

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
