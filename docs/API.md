# Nypun HRMS — API Reference

All endpoints are JSON over HTTP. Authentication uses the `nupurhrms_session` httpOnly cookie set by `POST /api/auth/login`. Errors return `{ "error": "message" }` with status `400` (validation), `401` (no session), `403` (role), `404` (missing), `409` (conflict) or `500`.

Roles required are shown per endpoint; "any" = any authenticated role.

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
| POST | `/api/attendance/check-in` | any (with employee) | `{ lat?, lng? }` (both or neither); outside/missing coordinates are rejected when enforcement is enabled, otherwise flagged; late computed in the company timezone with the shift's grace override. Rejected (`409`) on an approved-leave day or in a payroll-locked month |
| POST | `/api/attendance/check-out` | any (with employee) | `{ lat?, lng? }` (both or neither); computes worked minutes, early leave, status; auto-creates `OvertimeLog` when OT rules detect overtime and clears stale auto OT when none is detected |
| GET | `/api/attendance?month=YYYY-MM&employeeId=` | any | Employees see own records; approvers see company-wide or filtered |
| GET | `/api/attendance/regularize` | any | Own requests; approvers see pending queue |
| POST | `/api/attendance/regularize` | any (with employee) | `{ date, checkIn "HH:MM", checkOut "HH:MM", reason }` |
| PATCH | `/api/attendance/regularize` | ADMIN, HR, MANAGER | `{ id, status: APPROVED \| REJECTED, note? }`; approval writes the attendance record through the full punch pipeline |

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
| POST | `/api/payroll/run` | ADMIN, HR | `{ month: "YYYY-MM" }`; idempotent per month; aggregates attendance, OT, late marks, LOP; statutory by company preset; marks OT logs PAID. A crashed `PROCESSING` run (heartbeat quiet >30 min) is cleared automatically so HR can retry. Days actually worked are never also paid as leave |
| DELETE | `/api/payroll/run?id=` | ADMIN, HR | Deletes a DRAFT/FAILED (or stale PROCESSING) run so the month can be re-run |
| GET | `/api/payroll/payslips?month=YYYY-MM` | any | Runs list + payslips. **All** payslips only for ADMIN/HR (MANAGER/EMPLOYEE see their own); non-HR responses omit run totals |

## Reports

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| GET | `/api/reports?month=YYYY-MM&type=attendance\|late\|overtime` | ADMIN, HR, MANAGER | Per-employee monthly rows (CSV-ready) |

## AI (Nypun AI — GLM-powered)

All AI endpoints return `503` with a friendly message when the GLM service is unreachable or credentials are not configured, and `429` with `Retry-After` when the per-user rate limit trips.

| Method | Endpoint | Roles | Body | Notes |
| --- | --- | --- | --- | --- |
| POST | `/api/ai/assistant` | any | `{ messages: [{ role: "user" \| "assistant", content ≤1200 }] }` (1–24, trimmed server-side to last 12) | Chat grounded in a role-scoped live snapshot: employees get their own attendance, leave balances and worked hours; approvers also get headcount, today's counts, pending approvals, OT hours, departments and announcements. Rate limit 10/min. Returns `{ reply }` |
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
| GET | `/api/tally/status` | ADMIN, HR | — | TCP reachability of the configured endpoint, effective ledger config, pending-sync count, last 5 sync-log rows (also logs the check) |
| GET | `/api/tally/export` | ADMIN, HR | `?type=masters\|vouchers&version=erp9\|prime2.0\|prime2.1[&from&to]` | Full Import Data XML envelope (download + manual import). Vouchers require `from`/`to`, capped at 92 days / 500 invoices / 100 lines / 5 MB |
| POST | `/api/tally/sync` | ADMIN, HR | `{ from, to, endpoint?, version? }` | Builds vouchers from issued invoices not yet synced and POSTs them to the Tally XML server. Private-LAN-only targets, pinned DNS, no redirects; marks synced invoices; non-idempotent by design |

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

## Conventions

- Months are `YYYY-MM` strings; dates are `YYYY-MM-DD`; times `HH:MM` in the **company's** IANA timezone (`Company.timezone`, default `Asia/Kolkata`). Server processes run in UTC (`TZ=UTC`); calendar math never uses server-local time.
- List endpoints are bounded: large lists (`/api/employees`, `/api/users`, `/api/audit`) accept `page`/`pageSize` and return a `pagination` meta object; reference lists are capped (200–500 rows).
- A month with a `COMPLETED`/`LOCKED` payroll run is immutable: attendance punches, regularization, overtime and leave mutations for dates inside it return `409`.
- IDs are opaque cuids; never guess or reuse.

> Device coordinates are client attestations and can be spoofed on an unmanaged device. Geo-fencing is an operational control, not cryptographic proof of physical presence.
