# Nypun HRMS — API Reference

All endpoints are JSON over HTTP. Authentication uses the `nupurhrms_session` httpOnly cookie set by `POST /api/auth/login`. Errors return `{ "error": "message" }` with status `400` (validation), `401` (no session), `403` (role), `404` (missing), `409` (conflict) or `500`.

Session JWTs are purpose-bound: terminal tokens are rejected by ordinary APIs even if replayed under the normal cookie.

Roles required are shown per endpoint; "any" = any authenticated role.

## Pay policies, settlements, contractor invoices and tasks

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| GET/POST | `/api/compensation` | HR, ADMIN | Effective-dated Indian compensation proposals (state, category, notification references, eligibility, PF/ESI/PT rates, employer benefits). Approval needs a designated compliance reviewer (chosen in Settings → Permissions, or listed in `COMPLIANCE_REVIEWERS`) who is neither the proposer nor the subject. `403` when the caller is not a designated reviewer |
| GET/PUT | `/api/settings/compliance-reviewers` | ADMIN (permissions.manage) | List active administrators with `selected` / `fromEnv`; `PUT {userIds}` replaces the designated reviewers (active admins of the company only; an admin cannot add themselves, another admin must; the other admins are notified; audited). Both return `self` |
| GET | `/api/settlements/preview?code=` | ADMIN, HR | Read-only statutory gratuity: calendar service, five-year eligibility by default (4 y + 240 days requires reviewed `GRATUITY_ALLOW_240_DAYS=true`), 15/26 of verified monthly basic+DA per payable year (fractions exceeding six months round up), ₹20,00,000 ceiling. DA uses earning code `DA` in the salary structure. Missing verified wages returns `409`. Returns the human-readable basis; writes nothing |
| GET/POST | `/api/settlements` | ADMIN (+HR to prepare) | Exit handover and full-and-final settlement. Preparation requires an exited employee, the final month's paid payroll and returned assets. Gratuity above the computed entitlement is refused (`409`); discretionary additions use `other`. `GET ?id=&type=handover\|settlement` streams the PDF |
| GET/POST | `/api/contractors/invoices` | `contractors.manage` (review/pay company-wide; `pay` also needs `finance.pay`) | Provider invoices. `create` takes optional `supplierGstin` (else the provider's GST licence); CGST/SGST vs IGST come from the company and provider states (no hard-coded state). Approval (independent Admin) reconciles every rostered worker to that month's payslip; a second APPROVED/PAID invoice for the same provider and month is refused (`409`) unless `review` sends `supplementary: true`. `pay` records a completed bank payment with `paidOn`. A gratuity amount above the statutory figure for that employee is refused (`409`) and the statutory figure is stored with the breakdown |
| GET | `/api/contractors/invoices/pdf?id=` | ADMIN, HR | Provider invoice PDF |
| GET | `/api/tasks` `/api/tasks/...` | ADMIN, HR | Internal HR tasks, private comments, submit/review, reminders (Admin) and `POST /api/tasks/reminders` for a scheduler using `CRON_SECRET` |
| GET/POST | `/api/tasks/files?taskId=` | ADMIN, HR | Private encrypted attachments (PDF/JPEG/PNG ≤2 MB) on internal tasks; HR sees only tasks assigned to them |
| GET/POST | `/api/finance` | submit `finance.claims.submit`; review `finance.review`, pay `finance.pay` (within the caller's plants) | Expense claims, salary advances with instalment ledger, petty cash vouchers (petty cash needs company-wide `finance.review`). Rows carry `canReview` / `canPay` |
| GET/POST | `/api/documents?type=upload\|verify` | owner / ADMIN, HR | Encrypted employee documents; independent verification |
| GET/POST | `/api/field` | any / ADMIN, HR | Client sites, daily assignments and gate passes |

## Office face attendance and extra time

The office door device (a single shared Android phone or tablet) authenticates
with its **own** key, never a user session, so colleagues without a smartphone
still punch. The device never holds face templates: it posts the descriptor
its camera captured, the **server** finds whose face it is (1:N over the
company's enrolled templates) and hands back a single-use punch code. The
punch needs that code, re-checks the face, and then the normal attendance
pipeline (geofence, shift, payroll lock, leave/gate-pass blocks) runs
unchanged.

Flow: `identify` (descriptor) -> server 1:N match -> `{identity, slip}` (slip =
single-use KIOSK punch code, 2 minutes, bound to the employee and the moment)
-> `punch` (identity + slip + evidence) -> check-in / check-out.

Device endpoints send `x-device-key: pdev_…`; user endpoints use the session
cookie. The two are never accepted on the same request.

| Method | Endpoint | Auth | Notes |
| --- | --- | --- | --- |
| GET | `/api/punch` | device key | Kiosk bootstrap: registered device (`requiresLocation` when it is geofenced, `direction` IN / OUT / BOTH), presence policy, enrolled employees (names and codes only), company timezone and today's date. `401` for an unknown or disabled key |
| POST | `/api/punch` `{action:"identify"}` | device key | `{descriptor (128 numbers), quality, capturedAt, moment?}`. The server checks the capture is fresh, matches the descriptor 1:N against the company's active templates with the policy's `matchThreshold`, and answers `{identity, slip, moment, templateId, similarity, employee}`: `identity` is a signed token (90 s, bound to this device), `slip` a single-use punch code (2 minutes, bound to the employee and the moment). Without `moment` the server decides IN or OUT from the day's punches. A device registered as IN-only or OUT-only (the check-in and check-out phones at a gate) always uses its own direction: another `moment` gets `400`, and a scan it cannot record gets `409` before any punch code is issued (already checked in at the IN phone; already checked out at the OUT phone). Throttled per device (40 scans / min; 15 unrecognised faces / 5 min pause the device) and per employee (8 / 10 min); bursts are audited and alert HR. An unrecognised face gets `403` |
| POST | `/api/punch` `{action:"punch"}` | device key | `{identity, slip, moment:"IN"\|"OUT", evidence:{method:"FACE", descriptor, quality, capturedAt, ...}, passkey?, operator?, lat?, lng?, accuracy?, locatedAt?}`. The slip is checked first and consumed with the attendance write. The server re-checks the face, records a `FaceAttempt`, and runs check-in/check-out. A geofenced device (its own coordinates, else its plant's) must send a fresh fix: `lat`, `lng` and `locatedAt` no older than 2 minutes, within the fence radius (at least 50 m); its registered coordinates are never used in place of a missing fix. `passkey` carries the `KIOSK_PUNCH` assertion when the policy sets `passkeyRequired`. A failed checkout because no check-in exists is reported to HR instead of inventing hours (once per slip). On an IN-only or OUT-only device any other `moment` gets `400` |
| GET | `/api/punch/roster` | device key | Who is enrolled on this device: `employeeId`, `code`, `name` only. Face templates are never sent to any client, so a copied device key yields no face data to replay. Bounded (`truncated: true` and `X-Roster-Truncated` when cut); `Cache-Control: private, no-store` |
| GET | `/api/punch/status?date=` | device key | Punch flags only (`checkedIn`, `checkedOut`) so the kiosk knows whether the scanned face is checking in or out. No times, no hours, no salary |
| POST | `/api/punch/buddy` | device key | `{code, targetEmployeeId, descriptor, quality, capturedAt}` — HR/Admin/Manager verifying a coworker (the employee named by `identify`). The operator's own face must match their template on the server, buddy punches must be enabled on the device *and* in the company policy, and the operator cannot verify themselves. Returns a secret bound to (device, operator, employee) that `/api/punch` re-derives |
| GET | `/api/punch/passkey?code=` | device key | WebAuthn options for an employee who enrolled a passkey on this phone (challenge purpose `KIOSK_PUNCH`) |
| GET/POST | `/api/punch-devices` | ADMIN (GET also HR) | `create` returns the plaintext `pdev_…` key **once** (only its SHA-256 is stored); `update` for label/location/radius/flags; `rotate` issues a new key. `GET` adds 7-day `FaceAttempt` counts and the company's locations |
| GET/POST | `/api/biometrics` | any / ADMIN, HR | `GET ?self=1` = your own enrolment status. HR/Admin get the status board (who is enrolled, failures in 7 days) and the verifier list. `POST {action:"enroll"}` needs 3–8 samples, `quality` and explicit `consent: true` + `consentText`; self-enrolment is open to the employee, enrolling someone else is ADMIN-only. `POST {action:"revoke"}` withdraws consent (own face) or removes it as HR/Admin. Descriptors are never returned |
| GET/POST/DELETE | `/api/webauthn/register` | any (with employee) | Passkey registration options, attestation verification, and removal of a lost device |
| GET | `/api/webauthn/authenticate` | any (with employee) | Fresh `AUTHENTICATE` challenge (5 min) for punching with this account's passkey. The assertion is verified inside check-in/check-out, so a punch assertion can never satisfy the kiosk's `KIOSK_PUNCH` purpose (or the reverse) |
| GET/PATCH | `/api/attendance/hour-extension` | any | `PATCH` = today's eligibility (`extraMinutes`, `requestableMinutes`, `minimumMinutes`, `dailyCapMinutes`, existing request). `GET ?month=` = own requests, or the approver queue |
| POST | `/api/attendance/hour-extension` `{action:"request"}` | linked employee | Requires a closed check-out today, at least `otRules.minimumMinutes` past shift end, an unlocked payroll month, and no earlier request for that date. The amount is capped at `dailyCapHours` |
| POST | `/api/attendance/hour-extension` `{action:"review"}` | ADMIN, HR, MANAGER | `{id, approve, approvedMinutes?, compOffMinutes?, note?}`. The requester can never review their own request. Approved minutes are capped at the requested amount; the payable part upserts an `APPROVED` `OvertimeLog` with the working-day/night multiplier, the comp-off part is stored on the request. Reviewed requests cannot be re-reviewed (`409`) |

**Face data handling.** The camera frame never leaves the phone: only a
128-number descriptor, a quality score and a capture timestamp are uploaded,
and matching happens on the server. Stored templates never leave the server.
Models are served from this origin (`/face-models`, `/vendor/face-api.esm.js`)
so nothing reaches a third-party CDN. Consent text, actor and timestamp are
stored with the template; revoking a template is immediate.

## Shared attendance terminal (employees without a phone)

The office keeps one shared phone/tablet at the door. Workers who have no
smartphone (and no company email) punch there with an **employee code + PIN**
issued by HR; the same tab does check-in *and* check-out. The terminal is a
separate installable app (`/attendance-app`, own manifest + `public/attendance-app/sw.js`)
so an HR session never has to stay open on the shared device.

| Method | Endpoint | Auth | Notes |
| --- | --- | --- | --- |
| POST | `/api/attendance/terminal` `{action:"identify",code,pin,companyCode?}` | — | Checks code + PIN against the bcrypt `User.pinHash`. Returns `{challenge, employee{code,name}}`, plus `pinUpgrade: true` and a notice when the PIN is a legacy 4- or 5-digit one (it still works; HR should issue a 6-8 digit PIN). The challenge is signed, single-purpose and expires in 3 minutes. A terminal may bind itself to one company with `companyCode` and/or a registered device key (`x-device-key`); an unknown or mismatched binding matches nobody. Wrong code and wrong PIN give the same `401`; unknown codes still run a bcrypt compare, so timing does not reveal who exists. Only failures count against the limits, and a correct PIN returns its reservations: 8 / code per 5 min, 5 / code and client (address, device or company code) per 15 min, 60 / address per 5 min when `TRUST_PROXY_HEADERS=true`, and a company budget of 50 failures per 15 min (spraying one PIN across many codes pauses that company's terminal sign-in, audited as `TERMINAL_PIN_BURST` with an alert) → `429` with `Retry-After` |
| POST | `/api/attendance/terminal` `{action:"sign-in",challenge}` | — | Exchanges a valid challenge for a **punch-only** session (`loginMethod:"code"`) in its own `nupurhrms_terminal` cookie, which the browser drops after 15 minutes (the terminal screen ends it seconds after the punch). The normal session cookie is not touched, so the HR user who set the device up stays logged in on their own browser |
| GET/POST/DELETE | `/api/users/pins` | ADMIN (GET also HR) | `GET ?q=` roster with `hasPin`/`pinSetAt`/`lastUsedAt` and a summary. `POST {employeeCode, pin?}` sets a 6-8 digit PIN, generates one when omitted, and returns the plaintext **once**. `DELETE ?employeeCode=` revokes it. Only bcrypt hashes are stored. Older 4- and 5-digit PINs keep working at the terminal until reset |
| POST | `/api/attendance/sheet` `{code}` | — | "Forgot PIN": issues an attendance slip (8-character, ambiguity-free token, 30 min). The answer is identical whether or not the code exists or has a PIN (always a token, never a name), so nobody can enumerate employees. When several companies use the same code each gets its own slip, confirmable only by that company's HR |
| POST | `/api/attendance/sheet` `{action:"preview",token}` | ADMIN, HR | Shows whose slip it is (`employee{code,name}`) so HR can check the worker's ID before confirming |
| POST | `/api/attendance/sheet` `{action:"confirm",token}` | ADMIN, HR | HR confirms the slip at the desk. Single-use, audited (`PIN_RESET_CONFIRMED`); returns the employee |
| POST | `/api/attendance/sheet` `{action:"reset",token,pin}` | — | Sets a new PIN, allowed only for a slip HR confirmed in the last 15 minutes. The slip is claimed atomically, so two concurrent resets cannot both use it. HR never sees or chooses the PIN |

A code session is accepted only where attendance is recorded — `GET
/api/attendance` (always the signed-in employee's own card, even for an HR or
Admin account), `POST /api/attendance/check-in`,
`POST /api/attendance/check-out`, `POST /api/attendance/hour-extension`,
`GET /api/auth/me` — via `requireAuth(undefined, { allowCodeSession: true })`.
Every other route answers `403` ("This terminal session can only record
attendance") and `src/middleware.ts` redirects a code session that opens an HRMS
page to `/attendance-app`. Every punch still runs the full pipeline: geofence,
shift, payroll lock, leave/gate-pass blocks. Logout clears both cookies.

## Auth

| Method | Endpoint | Roles | Body / Query | Notes |
| --- | --- | --- | --- | --- |
| POST | `/api/auth/login` | — | `{ email, password }` | Sets session cookie, returns user + role. Dual-throttled: 10 failures / 5 min per email+IP and 50 / 5 min per email → `429` with `Retry-After`. Unknown accounts still run a bcrypt compare (no account-existence timing oracle) |
| POST | `/api/auth/logout` | any | — | Clears cookie; writes a `LOGOUT` audit row |
| GET | `/api/auth/me` | any | — | Current user, employee profile, company |
| POST | `/api/auth/password` | any | `{ currentPassword, newPassword }` | Changes the password and clears the first-login requirement. Throttled (5 / 15 min per user); revokes all other sessions via token version |
| GET | `/api/users?page=&pageSize=` | ADMIN | — | Company user accounts, current roles and active state (paginated, default 200/max 500, `pagination` meta returned) |
| PATCH | `/api/users` | ADMIN | `{ userId, role?, isActive?, resetPassword? }` | Role/account administration; reset returns a one-time random password. Password resets and deactivation revoke outstanding sessions |
| GET | `/api/health` | — | — | Liveness/readiness probe: checks the database and returns `{ status: "ok" }` (503 when the DB is unreachable); used by the Docker healthcheck |

## Employees

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| GET | `/api/employees?q=&departmentId=&status=&page=&pageSize=` | ADMIN, HR, MANAGER | Search by name/code/email. `status` must be `ACTIVE\|ON_LEAVE\|SUSPENDED\|EXITED` (else `400`); paginated (default 100/max 200, `pagination` meta). MANAGER responses have salary/bank/statutory fields stripped |
| POST | `/api/employees` | ADMIN, HR | Full payload; `createLogin: true` provisions a user and returns a random temporary password once. Referenced org IDs must belong to this company |
| GET | `/api/employees/:id` | ADMIN, HR, MANAGER | Includes org, salary, login role (salary/bank fields stripped for MANAGER) |
| PATCH | `/api/employees/:id` | ADMIN, HR | Partial update incl. status, org mapping, salary. Referenced department/designation/location/manager/shift IDs must belong to this company (else `400`). Setting status `EXITED` deactivates the linked login and revokes its sessions; any other status restores it |
| DELETE | `/api/employees/:id` | ADMIN | **Soft exit**: sets status `EXITED` + deactivates login. Attendance, leave and payroll history are preserved (statutory compliance) |
| GET | `/api/departments` | any | Departments + designations |
| POST | `/api/departments` | ADMIN, HR | `{ kind: "DEPARTMENT" \| "DESIGNATION", name, code? , level? }` |

## Attendance

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| POST | `/api/attendance/check-in` | any (with employee) | `{ lat?, lng?, passkey? }` (coordinates both or neither); outside/missing coordinates are rejected when enforcement is enabled, otherwise flagged; late computed in the company timezone with the shift's grace override. When the biometrics policy sets `passkeyRequired`, a verified `passkey` assertion (from `GET /api/webauthn/authenticate`) is required — a shared-terminal code session is exempt. Rejected (`409`) on an approved-leave day or in a payroll-locked month |
| POST | `/api/attendance/check-out` | any (with employee) | `{ lat?, lng?, passkey? }` (both coordinate rules and the passkey rule as for check-in); computes worked minutes, early leave, status; auto-creates `OvertimeLog` when OT rules detect overtime and clears stale auto OT when none is detected |
| GET | `/api/attendance?month=YYYY-MM&employeeId=` | any | Employees see own records; approvers see company-wide or filtered. Response includes `passkeyRequired` so the punch card can gather a passkey assertion when the policy demands one |
| GET | `/api/attendance/regularize` | any | Own requests; approvers see pending queue |
| POST | `/api/attendance/regularize` | any (with employee) | `{ date, checkIn "HH:MM", checkOut "HH:MM", reason }` |
| PATCH | `/api/attendance/regularize` | ADMIN, HR | `{ id, revision, status: APPROVED \| REJECTED, note? }`; approval writes the attendance record through the full punch pipeline |
| GET | `/api/attendance/late-adjustments?month=YYYY-MM` | any | Own requests, or tenant queue for HR/Admin. No review notes in this response. |
| POST | `/api/attendance/late-adjustments` | linked employee | `{attendanceId, requestedMinutes, reason}`; one pending per day |
| PATCH | `/api/attendance/late-adjustments` | HR, ADMIN | `{id, approvedMinutes, note}`; zero rejects; self-review denied |

Punch requests accept optional `accuracy` in metres. Managers see their own raw attendance, not company GPS records. The first regularization submission defaults to revision 1; review must include the current revision after resubmission.

## Contractors

`GET /api/contractors?month=YYYY-MM&id=...` returns providers and only the selected provider's linked monthly workers. `POST /api/contractors` accepts `action` = `create`/`edit` (name, contactPerson, phone, licenseNo), `activate` (active), `assign` (month, code), or `remove` (month, workerId). Include provider `id` except on creation. Admin and HR only.

### Labour-provider module and provider portal

Whether the module exists at all is decided per organization by the **platform
administrator** (`Company.modulesJson`, see [PLATFORM_ADMIN](PLATFORM_ADMIN.md)).
Off is the default for a new organization: `GET/POST /api/contractors`,
`/api/contractors/invoices*`, `/api/contractors/account` and `/api/supplier`
answer `403` until it is switched on, including for the tenant administrator.

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| GET | `/api/contractors/account` | ADMIN, HR | Providers with `login: {email, isActive, lastLoginAt} \| null` and a worker count |
| POST | `/api/contractors/account` | ADMIN, HR | `{action:"create", id, email}` makes one login per provider and returns the one-time password (shown once); `{action:"reset", id}` rotates it. Both bump `tokenVersion`, so an open portal closes |
| PATCH | `/api/contractors/account` | ADMIN, HR | `{id, active}` disables/enables the provider login; disabling revokes the session |
| DELETE | `/api/contractors/account?id=` | `contractors.manage` (company-wide) | Removes the link, deactivates the login and keeps the audit trail |
| GET | `/api/supplier?month=YYYY-MM` | CONTRACTOR | The provider's own portal: its roster, per-worker day-wise attendance (in/out, worked, OT) and its own supplier invoices. The provider is taken from the session (`Contractor.userId`), never from the query; a `contractorId` parameter is ignored |

A provider login (`Role.CONTRACTOR`) is read-only and single-purpose: no
employee salary, gross/net, deductions or payslips are returned, other providers
and other companies are unreachable, and it has no access to payroll, employees,
settings, the contractor roster or PIN/device APIs. `src/middleware.ts` sends it
to `/supplier` and nowhere else.

## Overtime

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| GET | `/api/overtime?month=YYYY-MM` | any | Own logs + policy + monthly usage; approvers also get pending queue |
| POST | `/api/overtime` | any (with employee) | `{ date, plannedMinutes, reason }` → status `PENDING` |
| PATCH | `/api/overtime/:id` | ADMIN, HR, MANAGER | `{ status: APPROVED \| REJECTED, actualMinutes?, note? }`; multiplier resolved by OT type at approval |

## Shifts

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| GET | `/api/shifts` | any | Shift types + active roster (own roster for employees) |
| POST | `/api/shifts` | ADMIN, HR | `{ action: "create", name, code, startTime, endTime, graceMinutes?, isNightShift?, workingDays?, color? }` |
| POST | `/api/shifts` | ADMIN, HR | `{ action: "assign", employeeId, shiftTypeId, startDate }` — closes prior open assignment |

## Leave

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| GET | `/api/leave` | any | Types, own balances (types not used yet this year appear with `projected: true` and their opening balance), requests, `viewerEmployeeId`; approvers get pending queue |
| POST | `/api/leave` | any (with employee) | `{ leaveTypeId, startDate, endDate, isHalfDay?, reason }`; balance-guarded |
| PATCH | `/api/leave/requests/:id` | ADMIN, HR, MANAGER (any status) or **owner (CANCELLED only)** | `{ status: APPROVED \| REJECTED \| CANCELLED, note? }`; moves balance, marks attendance `ON_LEAVE`. Employees may cancel their own pending requests; managers and HR cannot approve/reject their own (`403`) |
| GET | `/api/leave/types` | any | Leave types with `requestCount`, `balanceCount` |
| POST | `/api/leave/types` | ADMIN, HR | `{ name, code, annualQuota?, accrualPerMonth?, isCarryForward?, maxCarryForward?, isEncashable?, requiresDocument?, isPaid? }`; code unique per company |
| PATCH | `/api/leave/types?id=` | ADMIN, HR | Any of the above; affects balances opened afterwards |
| DELETE | `/api/leave/types?id=` | ADMIN, HR | `409` if any request or balance uses it |

## Payroll

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| POST | `/api/payroll/run` | ADMIN, HR | `{ month: "YYYY-MM" }`; idempotent per month; aggregates attendance, OT, late marks, LOP; statutory by company preset (PF on basic + DA; ESI coverage judged without OT; PT by monthly slab; TDS under the FY 2025-26 new regime with the 87A rebate, marginal relief and 4% cess, surcharge not modelled); allocates payable OT, never more than the time actually worked beyond the schedule that day (all worked time on a week-off or holiday); late marks deduct one half-day per N marks; does not confirm payment. A crashed `PROCESSING` run (heartbeat quiet >30 min) is cleared automatically so HR can retry. Days actually worked are never also paid as leave |
| DELETE | `/api/payroll/run?id=` | ADMIN, HR | Deletes a DRAFT/FAILED (or stale PROCESSING) run so the month can be re-run |
| PATCH | `/api/payroll/run` | ADMIN | `{id,action:"approve"}` by a different user, then `{id,action:"record-payment",reference}` after payment |
| GET | `/api/payroll/payslips?month=YYYY-MM` | ADMIN, HR | Runs and payslips. Other roles get 403. |
| GET | `/api/tally/payroll?month=YYYY-MM&type=preview` | ADMIN, HR | Approved payroll only. `masters` and `journals` return XML downloads. |

Attendance, shifts (assignments) and payslip registers accept `page` and `pageSize` and return `total` and `totalPages`. See [payroll operating guide](PAYROLL_RULES.md) for upgrade and accounting limitations.

## Reports

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| GET | `/api/reports?month=YYYY-MM&type=attendance\|late\|overtime` | ADMIN, HR, MANAGER | Per-employee monthly rows (CSV-ready) |

## AI (Nypun AI — GLM-powered)

All AI endpoints return `503` with a friendly message when the GLM service is unreachable or credentials are not configured, and `429` with `Retry-After` when the per-user rate limit trips.

| Method | Endpoint | Roles | Body | Notes |
| --- | --- | --- | --- | --- |
| GET | `/api/ai/assistant` | any but CONTRACTOR | Suggested questions for the caller's scope (`{ suggestions }`) |
| POST | `/api/ai/assistant` | any but CONTRACTOR | `{ messages: [{ role: "user" \| "assistant", content ≤1200 }] }` (1–24, trimmed server-side to last 12) | Chat grounded in a role-scoped live snapshot: employees get their own attendance, leave balances and worked hours; approvers also get headcount, today's counts, pending approvals, OT hours, departments and announcements. Rate limit 10/min. Names, codes, emails, phones, PAN, Aadhaar and bank details are replaced by placeholders before the model sees them and restored in the reply; HR/ADMIN figures are limited to their plants. Returns `{ reply }` |
| POST | `/api/ai/announcement` | ADMIN, HR | `{ points (10–800 chars), tone: "formal" \| "friendly" \| "urgent" \| "celebratory" }` | Drafts `{ draft: { title, body } }` for the publish form; publishing stays manual. Rate limit 5/min |
| POST | `/api/ai/insights` | ADMIN, HR, MANAGER | `{ month: "YYYY-MM", type: "attendance" \| "late" \| "overtime" }` | Recomputes report rows server-side (same engine as the Reports table) and returns `{ insights, rowCount }`. Rate limit 6/min |

## Invoices & Billing (GST)

| Method | Endpoint | Roles | Body / Query | Notes |
| --- | --- | --- | --- | --- |
| GET | `/api/clients` | ADMIN, HR, MANAGER | `?type=CUSTOMER\|VENDOR&q=` | Ledger masters (max 500) |
| POST | `/api/clients` | ADMIN, HR | `{ code, name, type?, gstin?, pan?, address… }` | `code` becomes the Tally ledger name; unique per company; GSTIN structure-validated |
| PATCH | `/api/clients/:id` | ADMIN, HR | partial client | GSTIN normalised to uppercase |
| DELETE | `/api/clients/:id` | ADMIN, HR | — | Blocked when invoices exist → deactivates instead, preserving ledger history |
| GET | `/api/invoices` | ADMIN, HR, MANAGER | `?status&clientId&from&to` | Includes client summary; max 200 rows |
| POST | `/api/invoices` | ADMIN, HR | `{ clientId, date, dueDate?, discount?, notes?, lines[{description, hsnCode?, qty, rate, gstRate}] }` (1–100 lines) | Totals always computed server-side (discount allocation, CGST/SGST vs IGST, round-off); numbering `PREFIX-FY-0001`; created as DRAFT. Returns 201 `{ invoice }` |
| GET | `/api/invoices/:id` | ADMIN, HR, MANAGER | — | Full invoice with client + lines |
| PATCH | `/api/invoices/:id` | ADMIN, HR | `{ status?, amountPaid?, notes?, dueDate? }` | Guarded transitions: DRAFT→ISSUED/CANCELLED, ISSUED→PARTIALLY_PAID/PAID/CANCELLED; amountPaid ≥ total auto-sets PAID |
| DELETE | `/api/invoices/:id` | ADMIN, HR | — | DRAFT only |
| GET | `/api/invoices/:id/pdf` | ADMIN, HR, MANAGER | — | GST tax-invoice PDF (`application/pdf`) |

## Tally ERP

| Method | Endpoint | Roles | Body / Query | Notes |
| --- | --- | --- | --- | --- |
| GET | `/api/tally/status` | ADMIN, HR | `?probe=1` | Effective ledger config, pending-sync count, recent sync-log rows and the last recorded check (`lastCheck`, `probed: false`) without contacting Tally; only `?probe=1` ("Check connection") tests TCP reachability, reads companies/ledgers and logs the check |
| GET | `/api/tally/export` | ADMIN, HR | `?type=masters\|vouchers&version=erp9\|prime2.0\|prime2.1[&from&to]` | Full Import Data XML envelope (download + manual import). Vouchers require `from`/`to`, capped at 92 days / 500 invoices / 100 lines / 5 MB |
| POST | `/api/tally/sync` | ADMIN, HR | `{ from, to, endpoint?, version? }` | Builds vouchers from issued invoices not yet synced and POSTs them to the Tally XML server. Private-LAN-only targets, pinned DNS, no redirects; marks synced invoices; non-idempotent by design |

| POST | `/api/tally/masters` | ADMIN, HR | — | Creates the ledgers pushed vouchers need (one party ledger per active client under Sundry Debtors/Creditors with `LEDSTATENAME`, `PARTYGSTIN`, `INCOMETAXNUMBER`, `ADDRESS.LIST`, plus the Sales/CGST/SGST/IGST/Round Off ledgers from Billing settings). Only ledgers missing in Tally are sent; idempotent by name |
| POST | `/api/tally/reconcile` | ADMIN | `{ claimId, invoiceIds[], outcome: "IMPORTED"\|"NOT_IMPORTED" }` | Resolves a sync batch whose Tally reply was lost (claim older than 2 minutes): marks the listed invoices synced or releases them for another push. Audited (`TALLY_RECONCILED`); see docs/INTEGRATIONS.md |

With `TALLY_EDUCATION_MODE` (or the Billing setting) on, sales vouchers and the payroll journal/payment vouchers are dated on the nearest day TallyPrime Educational mode accepts (1st, 2nd or 31st) in the same month.

`413` is returned when export caps are exceeded; `502` when Tally replies with `LINEERROR`/`ERRORS`; `400` when the endpoint fails the SSRF guard.

## Dashboard & Settings

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| GET | `/api/dashboard` | any | Today's counts, 14-day trend, OT month hours, my punch, pending approvals, announcements, next holiday |
| GET | `/api/settings` | ADMIN, HR, MANAGER | Company (with locations) + merged rule engines + `viewer.role`. MANAGER gets billing settings and precise geo coordinates redacted |
| PATCH | `/api/settings` | ADMIN | `{ name?, timezone?, enforceGeoFence?, weekOffDay?, otRules?, lateRules?, payrollRules?, billing? }` — Zod-validated rule updates (`timezone` must be a valid IANA name) |
| GET | `/api/holidays?year=YYYY` | any | Company holiday calendar for the year |
| POST | `/api/holidays` | ADMIN, HR | `{ name, date "YYYY-MM-DD", region?, isPaid? }`; unique per company+date |
| DELETE | `/api/holidays?id=` | ADMIN, HR | Removes a holiday |
| GET | `/api/locations` | any | Work locations with `employeeCount`, `hasGeoFence`; coordinates only for ADMIN/HR |
| POST | `/api/locations` | ADMIN, HR | `{ name, address?, geoLat?, geoLng?, geoFenceRadiusM 25–5000 (default 200) }`; lat/lng together |
| PATCH | `/api/locations?id=` | ADMIN, HR | Any of the above; `null` lat+lng removes the fence |
| DELETE | `/api/locations?id=` | ADMIN, HR | `409` while employees are assigned |
| GET | `/api/announcements` | any | Latest 20 announcements visible to the caller: company-wide plus own-department posts (ADMIN/HR see all) |
| POST | `/api/announcements` | ADMIN, HR | `{ title, body, audience?: "ALL" \| "DEPARTMENT", departmentId? }`; department must belong to this company |
| DELETE | `/api/announcements?id=` | ADMIN, HR | Removes an announcement |
| GET | `/api/notifications?unread=true` | any | Own notifications (latest 50) + `unreadCount` |
| PATCH | `/api/notifications` | any | `{ id }` marks one own notification read; `{ all: true }` marks all read |
| GET | `/api/audit?entity=&action=&userId=&page=&pageSize=` | ADMIN | Company audit trail, newest first (paginated; actor email resolved server-side) |

## Platform administration

Separate from company logins: platform administrators sign in at `/platform/login` with their own cookie (`nupurhrms_platform_session`) and manage organizations, not HR data. See docs/PLATFORM_ADMIN.md for provisioning.

| Method | Endpoint | Auth | Body / Query | Notes |
| --- | --- | --- | --- | --- |
| POST | `/api/platform/login` | — | `{ email, password }` | Throttled per email+IP and per email |
| POST | `/api/platform/logout` | platform | — | Clears the platform cookie |
| POST | `/api/platform/password` | platform | `{ currentPassword, newPassword }` | 12+ characters with upper, lower and a number; 5 attempts / 15 min |
| GET | `/api/platform/organizations` | platform | — | All organizations with plan, trial/paid status and usage |
| POST | `/api/platform/organizations` | platform | organization + first admin | Creates a company with default leave types and its first administrator (one-time password) |
| PATCH | `/api/platform/organizations/[id]` | platform | `{ action: "set-plan" \| "set-suspended" \| "extend-trial" \| "mark-paid" \| "reset-admin" \| "set-modules", … }` | One audited action per call |
| GET | `/api/platform/plans` | platform | — | Subscription plans |
| POST | `/api/platform/plans` | platform | plan fields | Creates a plan |
| PATCH | `/api/platform/plans/[id]` | platform | plan fields | Updates or deactivates a plan |
| GET | `/api/platform/audit` | platform | — | Platform audit trail |

## Conventions

- Months are `YYYY-MM` strings; dates are `YYYY-MM-DD`; times `HH:MM` in the **company's** IANA timezone (`Company.timezone`, default `Asia/Kolkata`). Server processes run in UTC (`TZ=UTC`); calendar math never uses server-local time.
- List endpoints are bounded: large lists (`/api/employees`, `/api/users`, `/api/audit`) accept `page`/`pageSize` and return a `pagination` meta object; reference lists are capped (200–500 rows).
- A month with a `PROCESSING`/`COMPLETED`/`LOCKED` payroll run is immutable: attendance punches, regularization, overtime and leave mutations for dates inside it return `409`.
- IDs are opaque cuids; never guess or reuse.

> Device coordinates are client attestations and can be spoofed on an unmanaged device. Geo-fencing is an operational control, not cryptographic proof of physical presence.
