# NupurHRMS — API Reference

All endpoints are JSON over HTTP. Authentication uses the `nupurhrms_session` httpOnly cookie set by `POST /api/auth/login`. Errors return `{ "error": "message" }` with status `400` (validation), `401` (no session), `403` (role), `404` (missing), `409` (conflict) or `500`.

Roles required are shown per endpoint; "any" = any authenticated role.

## Auth

| Method | Endpoint | Roles | Body / Query | Notes |
| --- | --- | --- | --- | --- |
| POST | `/api/auth/login` | — | `{ email, password }` | Sets session cookie, returns user + role. Rate-limited: 10 attempts / 5 min per email+IP → `429` with `Retry-After` |
| POST | `/api/auth/logout` | any | — | Clears cookie |
| GET | `/api/auth/me` | any | — | Current user, employee profile, company |
| POST | `/api/auth/password` | any | `{ currentPassword, newPassword }` | Changes the password and clears the first-login requirement |
| GET | `/api/users` | ADMIN | — | Company user accounts, current roles and active state |
| PATCH | `/api/users` | ADMIN | `{ userId, role?, isActive?, resetPassword? }` | Role/account administration; reset returns a one-time random password |

## Employees

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| GET | `/api/employees?q=&departmentId=&status=` | ADMIN, HR, MANAGER | Search by name/code/email |
| POST | `/api/employees` | ADMIN, HR | Full payload; `createLogin: true` provisions a user and returns a random temporary password once |
| GET | `/api/employees/:id` | ADMIN, HR, MANAGER | Includes org, salary, login role |
| PATCH | `/api/employees/:id` | ADMIN, HR | Partial update incl. status, org mapping, salary. Setting status `EXITED` deactivates the linked login; any other status restores it |
| DELETE | `/api/employees/:id` | ADMIN | **Soft exit**: sets status `EXITED` + deactivates login. Attendance, leave and payroll history are preserved (statutory compliance) |
| GET | `/api/departments` | any | Departments + designations |
| POST | `/api/departments` | ADMIN, HR | `{ kind: "DEPARTMENT" \| "DESIGNATION", name, code? , level? }` |

## Attendance

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| POST | `/api/attendance/check-in` | any (with employee) | `{ lat?, lng? }`; outside/missing coordinates are rejected when enforcement is enabled, otherwise flagged; late computed in the company timezone |
| POST | `/api/attendance/check-out` | any (with employee) | `{ lat?, lng? }`; computes worked minutes, early leave, status; auto-creates `OvertimeLog` when OT rules detect overtime |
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
| GET | `/api/leave` | any | Types, own balances, requests, `viewerEmployeeId`; approvers get pending queue |
| POST | `/api/leave` | any (with employee) | `{ leaveTypeId, startDate, endDate, isHalfDay?, reason }`; balance-guarded |
| PATCH | `/api/leave/requests/:id` | ADMIN, HR, MANAGER (any status) or **owner (CANCELLED only)** | `{ status: APPROVED \| REJECTED \| CANCELLED, note? }`; moves balance, marks attendance `ON_LEAVE`. Employees may cancel their own pending requests |

## Payroll

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| POST | `/api/payroll/run` | ADMIN, HR | `{ month: "YYYY-MM" }`; idempotent per month; aggregates attendance, OT, late marks, LOP; statutory by company preset; marks OT logs PAID |
| GET | `/api/payroll/payslips?month=YYYY-MM` | any | Runs list + payslips (own for employees, all for approvers) |

## Reports

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| GET | `/api/reports?month=YYYY-MM&type=attendance\|late\|overtime` | ADMIN, HR, MANAGER | Per-employee monthly rows (CSV-ready) |

## AI (Nupur AI — GLM-powered)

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
| GET | `/api/settings` | any | Company (with locations) + merged rule engines + `viewer.role` |
| PATCH | `/api/settings` | ADMIN | `{ name?, weekOffDay?, otRules?, lateRules? }` — Zod-validated rule updates |
| GET | `/api/holidays?year=YYYY` | any | Company holiday calendar for the year |
| POST | `/api/holidays` | ADMIN, HR | `{ name, date "YYYY-MM-DD", region?, isPaid? }`; unique per company+date |
| DELETE | `/api/holidays?id=` | ADMIN, HR | Removes a holiday |
| GET | `/api/announcements` | any | Latest 20 announcements |
| POST | `/api/announcements` | ADMIN, HR | `{ title, body }`; appears on all dashboards |
| DELETE | `/api/announcements?id=` | ADMIN, HR | Removes an announcement |

## Conventions

- Months are `YYYY-MM` strings; dates are `YYYY-MM-DD`; times `HH:MM` (server-side local timezone of the deployment).
- All list endpoints cap at 200–500 rows; add pagination params as data grows.
- IDs are opaque cuids; never guess or reuse.

> Device coordinates are client attestations and can be spoofed on an unmanaged device. Geo-fencing is an operational control, not cryptographic proof of physical presence.
