# NupurHRMS — API Reference

All endpoints are JSON over HTTP. Authentication uses the `nupurhrms_session` httpOnly cookie set by `POST /api/auth/login`. Errors return `{ "error": "message" }` with status `400` (validation), `401` (no session), `403` (role), `404` (missing) or `500`.

Roles required are shown per endpoint; "any" = any authenticated role.

## Auth

| Method | Endpoint | Roles | Body / Query | Notes |
| --- | --- | --- | --- | --- |
| POST | `/api/auth/login` | — | `{ email, password }` | Sets session cookie, returns user + role |
| POST | `/api/auth/logout` | any | — | Clears cookie |
| GET | `/api/auth/me` | any | — | Current user, employee profile, company |

## Employees

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| GET | `/api/employees?q=&departmentId=&status=` | ADMIN, HR, MANAGER | Search by name/code/email |
| POST | `/api/employees` | ADMIN, HR | Full payload; `createLogin: true` provisions a user (default password `NupurHR@123`) |
| GET | `/api/employees/:id` | ADMIN, HR, MANAGER | Includes org, salary, login role |
| PATCH | `/api/employees/:id` | ADMIN, HR | Partial update incl. status, org mapping, salary |
| DELETE | `/api/employees/:id` | ADMIN | Hard delete (cascades) |
| GET | `/api/departments` | any | Departments + designations |
| POST | `/api/departments` | ADMIN, HR | `{ kind: "DEPARTMENT" \| "DESIGNATION", name, code? , level? }` |

## Attendance

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| POST | `/api/attendance/check-in` | any (with employee) | `{ lat?, lng? }`; geo-fence validated per location; late computed vs shift + grace |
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
| GET | `/api/leave` | any | Types, own balances, requests; approvers get pending queue |
| POST | `/api/leave` | any (with employee) | `{ leaveTypeId, startDate, endDate, isHalfDay?, reason }`; balance-guarded |
| PATCH | `/api/leave/requests/:id` | ADMIN, HR, MANAGER | `{ status: APPROVED \| REJECTED \| CANCELLED, note? }`; moves balance, marks attendance `ON_LEAVE` |

## Payroll

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| POST | `/api/payroll/run` | ADMIN, HR | `{ month: "YYYY-MM" }`; idempotent per month; aggregates attendance, OT, late marks, LOP; statutory by company preset; marks OT logs PAID |
| GET | `/api/payroll/payslips?month=YYYY-MM` | any | Runs list + payslips (own for employees, all for approvers) |

## Reports

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| GET | `/api/reports?month=YYYY-MM&type=attendance\|late\|overtime` | ADMIN, HR, MANAGER | Per-employee monthly rows (CSV-ready) |

## Dashboard & Settings

| Method | Endpoint | Roles | Notes |
| --- | --- | --- | --- |
| GET | `/api/dashboard` | any | Today's counts, 14-day trend, OT month hours, my punch, pending approvals, announcements, next holiday |
| GET | `/api/settings` | any | Company (with locations) + merged rule engines |
| PATCH | `/api/settings` | ADMIN | `{ name?, weekOffDay?, otRules?, lateRules? }` — Zod-validated rule updates |

## Conventions

- Months are `YYYY-MM` strings; dates are `YYYY-MM-DD`; times `HH:MM` (server-side local timezone of the deployment).
- All list endpoints cap at 200–500 rows; add pagination params as data grows.
- IDs are opaque cuids; never guess or reuse.
