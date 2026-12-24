# Scheduled jobs

Nypun HRMS has no background worker, in-process timer or queue. Reminders,
alerts and escalations run when **your scheduler** (crontab, a Docker sidecar,
Vercel Cron, Kubernetes CronJob, Windows Task Scheduler...) calls one protected
endpoint:

```
POST /api/cron/run            run every job
POST /api/cron/run?job=NAME   run one job
Authorization: Bearer $CRON_SECRET
```

`GET` is accepted as well (Vercel Cron only sends GET). The response holds
counts only, for example:

```json
{ "ranAt": "2026-12-24T03:15:00.000Z",
  "jobs": [{ "job": "approval-sla", "companies": 12, "success": 12, "failed": 0, "skipped": 0 }] }
```

A wrong or missing secret gets `401`; an unknown `job` gets `404`. A job that
fails for one company is recorded as FAILED for that company and the other
companies still run, so the endpoint answers `200` even then: watch the
`failed` counts (or Settings > Scheduler).

## Jobs

| Job | What it does | Suggested interval |
| --- | --- | --- |
| `task-reminders` | Sends due HR task reminders (`HRTask.reminderAt`) | 5-15 min |
| `device-health` | Alerts ADMIN/HR once per outage when a punch machine goes offline | 5-15 min |
| `expiry-alerts` | Document, certificate, skill and contractor licence expiry alerts, on each company's own date | daily (more often is harmless) |
| `approval-sla` | Approval reminders and escalations (below) | 15-60 min |
| `scheduled-reports` | Runs saved reports that have a schedule (daily, weekly or monthly, company calendar) and leaves each recipient a snapshot built with that recipient's own permissions | hourly or daily |
| `leave-year-end` | Opens the new leave year: carries last year's unused days forward (capped by the leave type) and brings monthly-accrual balances up to date | daily |
| `comp-off-expiry` | Lapses unused comp-off days once their expiry date (earned date + the company's comp-off expiry days, default 90) has passed, and tells the employee | daily |
| `shift-swap-expiry` | Cancels shift swaps still pending on or after their date (and their open approval), audits `SHIFT_SWAP_EXPIRED` and tells the people involved | daily |
| `forgotten-checkout` | Finds check-ins from the last 7 days that no checkout can close any more (older than today, except a night shift still in its checkout grace) and asks the employee to submit a regularization for that date; their reporting manager (HR and administrators when there is none) is told too. Once per record (audit `FORGOTTEN_CHECKOUT_FLAGGED`); the attendance record itself is never changed (no automatic checkout or absence), and dates with a pending or approved regularization are skipped | daily (more often is harmless) |
| `lock-keys` | Database lock housekeeping: creates this and next month's payroll-period and attendance-lock keys (`HrmsLock`) on the company's calendar, so the guard triggers can hold them directly, and removes leftover `HrmsLockIntent` markers of months more than two back (waits at most 2 seconds for a live writer; the rest is left for the next run) | daily (more often is harmless) |

Every job runs once per active (not suspended) company. Calling `/api/cron/run`
every 15 minutes covers all of them; use `?job=` if you want different
intervals per job. The daily jobs work on each company's own calendar date
(its timezone), so running them more often is harmless: `leave-year-end` only
opens a row that does not exist yet and re-derives carried-forward days rather
than adding them, and `comp-off-expiry` records the lapsed days on the credit,
so a second run finds nothing left to do, and `forgotten-checkout` flags each record once. Comp-off days reserved by a pending
leave application are kept until that application is decided.

### Approval SLA

An approval step with an SLA (`slaHours` in the policy) gives the request a
deadline (`dueAt`) when that level starts.

1. **Reminder** - once `dueAt` has passed, the level's approvers (and anyone they
   delegated to that day) are notified once.
2. **Escalation** - once a further `slaHours` has passed (the step's own SLA is
   reused as the escalation margin: a 24-hour step escalates 48 hours after the
   level started), the company's active ADMIN users are notified once. The
   requester and the subject employee are never escalation targets.

Escalation is a notification only. The request is never reassigned, approved
or rejected. When an approver moves the request to its next level, that level
gets a fresh deadline and its own reminder and escalation. Steps without an
SLA are never reminded.

## CRON_SECRET

- Set `CRON_SECRET` in the app's environment. It must be **at least 24
  characters** or every cron call is refused; use 32 or more random characters,
  e.g. `openssl rand -hex 32`.
- The same secret protects the older single-purpose endpoints
  (`/api/tasks/reminders`, `/api/devices/health/check`,
  `/api/alerts/expiries/run`), which keep working. Point new schedules at
  `/api/cron/run` instead; you do not need both (running both is safe, just
  redundant).
- Send it only over HTTPS, and keep it out of logs and crontab files that others
  can read (use an environment file readable by the cron user only).

## Examples

### Linux crontab

```cron
# /etc/cron.d/nypun-hrms  (chmod 600; the secret lives in /etc/nypun-hrms.env)
*/15 * * * * hrms . /etc/nypun-hrms.env && curl -fsS -m 300 -X POST -H "Authorization: Bearer $CRON_SECRET" https://hrms.example.com/api/cron/run >/dev/null
```

`/etc/nypun-hrms.env` contains `CRON_SECRET=...` (same value as the app's).
`-m 300` gives a large run time to finish; `-f` makes curl fail (and cron mail
you) on a 401 or 5xx.

### Docker / docker compose

Run a tiny sidecar next to the app container:

```yaml
services:
  app:
    image: nypun-hrms
    environment:
      CRON_SECRET: ${CRON_SECRET}
  cron:
    image: alpine:3.20
    environment:
      CRON_SECRET: ${CRON_SECRET}
    # $$ stops compose from interpolating; the shell in the container expands it.
    command: >
      sh -c "apk add --no-cache curl &&
             while true; do
               curl -fsS -m 300 -X POST -H \"Authorization: Bearer $$CRON_SECRET\" http://app:3000/api/cron/run || echo 'cron run failed';
               sleep 900;
             done"
    depends_on: [app]
    restart: unless-stopped
```

(A simple loop rather than `crond`, because BusyBox `crond` does not pass the
container's environment, and with it the secret, to its jobs.)

Inside the compose network the app is reached as `http://app:3000`, so the
secret never leaves the host. (On a Kubernetes cluster the equivalent is a
`CronJob` running the same `curl`.)

### Vercel Cron

Add to `vercel.json`:

```json
{ "crons": [{ "path": "/api/cron/run", "schedule": "*/15 * * * *" }] }
```

Set `CRON_SECRET` in the project's environment variables: Vercel then sends
`Authorization: Bearer <CRON_SECRET>` with each call automatically (as a GET,
which the endpoint accepts). The route allows up to 300 seconds
(`maxDuration`); plans with lower limits or only daily crons should schedule
each job separately (`/api/cron/run?job=approval-sla` and so on).

## Idempotency, locking and failures

- **Idempotent jobs.** Each item is claimed with a conditional update before it
  is notified (`reminderAt` cleared, `offlineAlertedAt`/`alertedAt`/
  `remindedAt`/`escalatedAt` set), so calling the endpoint twice, retrying after
  a timeout, or running a job by hand never sends the same reminder twice.
- **One run at a time per job and company.** Each run is recorded in
  `ScheduledJobRun` and starts by inserting a RUNNING row; a unique index allows
  only one RUNNING row per job and company. A second run that overlaps is
  recorded as SKIPPED ("Already running") and does nothing.
- **Crashed runs.** If the process dies mid-run, its row stays RUNNING. Once it
  is older than the job's timeout (10-30 minutes depending on the job) the next
  run marks it FAILED ("Timed out") and proceeds.
- **Per-company isolation.** A failure in one company is recorded for that
  company only (a short error message; the details go to the server log) and
  the remaining companies still run.
- **No personal data in run records.** Results are counts only.

## Settings > Scheduler

Administrators (permission `scheduler.manage`) see every job with its latest
run and last success for their company, the recent runs, and a **Run now**
button that runs a job immediately for their own company only (recorded with
trigger "manual" and in the audit log). It is the same job as the cron run, so
it is safe to press at any time.

## Adding a job

Create `src/lib/jobs/<name>.ts` calling `registerJob({ name, label,
perCompany, timeoutMinutes, run })` from `src/lib/scheduler.ts`, and import it
from `src/lib/jobs/index.ts`. `run({ db, companyId, now })` must only touch
`companyId`'s data (for per-company jobs), be idempotent, and return a flat
object of counts.
