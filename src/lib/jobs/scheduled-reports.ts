import type { ReportFrequency } from "@prisma/client";
import { registerJob, type JobDb, type JobResult } from "../scheduler";
import { getCompanySettings } from "../attendance";
import { writeAudit } from "../audit";
import { logError } from "../logger";
import { notifyUsers } from "../notify";
import { datasetAccess, deniedFields, jsonStringList, reportCsv, reportSessions, ROW_CAP, runReport, storedConfig } from "../report-builder";
import { addCalendarDays, parseDateOnly, todayISO } from "../utils";

/**
 * Scheduled saved reports, per company.
 *
 * Due rule (company timezone, see getCompanySettings):
 *   DAILY    every day
 *   WEEKLY   on scheduleDay (0 = Sunday ... 6 = Saturday)
 *   MONTHLY  on scheduleDay (1-28, so every month has it)
 * A report is due when its most recent scheduled day (today or earlier) is on
 * or after the day it was created and after the day it last ran: a missed
 * day (scheduler down) is caught up once, never twice. The run is claimed by
 * moving `lastRunAt` with a compare-and-set, so overlapping or repeated
 * cron calls cannot send a report twice on one day.
 *
 * Each recipient gets their own snapshot built with THEIR permissions (never
 * the author's). Recipients who are inactive, lack the dataset permission or
 * the pay permission its fields need are skipped, and the owner is told how
 * many were. Snapshots can be downloaded for SNAPSHOT_TTL_DAYS days by their
 * recipient only; afterwards their content is cleared (download answers 410)
 * and the row is deleted SNAPSHOT_PURGE_DAYS later.
 */

/** Days a scheduled snapshot stays downloadable. */
export const SNAPSHOT_TTL_DAYS = 30;
/** Days after expiry before an expired snapshot row is deleted. */
export const SNAPSHOT_PURGE_DAYS = 60;

type Schedule = { frequency: ReportFrequency; scheduleDay: number | null };

/** The most recent scheduled day on or before `today` (YYYY-MM-DD), or null when not scheduled. */
export function lastScheduledDay(schedule: Schedule, today: string): string | null {
  const day = parseDateOnly(today);
  if (!day) return null;
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  switch (schedule.frequency) {
    case "DAILY":
      return today;
    case "WEEKLY": {
      const target = schedule.scheduleDay;
      if (target == null || target < 0 || target > 6) return null;
      return iso(addCalendarDays(day, -((day.getUTCDay() - target + 7) % 7)));
    }
    case "MONTHLY": {
      const target = schedule.scheduleDay;
      if (target == null || target < 1 || target > 28) return null;
      const y = day.getUTCFullYear();
      const m = day.getUTCMonth();
      return iso(day.getUTCDate() >= target ? new Date(Date.UTC(y, m, target)) : new Date(Date.UTC(y, m - 1, target)));
    }
    default:
      return null;
  }
}

/** Whether a report is due today; all days are company-calendar YYYY-MM-DD strings. */
export function isDue(schedule: Schedule, today: string, createdDay: string, lastRunDay: string | null): boolean {
  const due = lastScheduledDay(schedule, today);
  return !!due && due >= createdDay && (!lastRunDay || due > lastRunDay);
}

export async function runScheduledReports(db: JobDb, companyId: string, now: Date): Promise<JobResult> {
  const { timezone } = await getCompanySettings(companyId, db);
  const today = todayISO(now, timezone);
  const expiresAt = new Date(now.getTime() + SNAPSHOT_TTL_DAYS * 86_400_000);
  const result = { due: 0, ran: 0, snapshots: 0, skipped: 0, failed: 0, invalid: 0, expired: 0, purged: 0 };

  const reports = await db.savedReport.findMany({
    where: { companyId, frequency: { not: "NONE" } },
    select: { id: true, name: true, dataset: true, configJson: true, frequency: true, scheduleDay: true, recipientIds: true, lastRunAt: true, createdAt: true, createdById: true },
    orderBy: { id: "asc" },
  });

  for (const report of reports) {
    const lastRunDay = report.lastRunAt ? todayISO(report.lastRunAt, timezone) : null;
    if (!isDue(report, today, todayISO(report.createdAt, timezone), lastRunDay)) continue;
    result.due++;
    // Claim: only the run that moves lastRunAt from the value it read goes on.
    const claimed = await db.savedReport.updateMany({ where: { id: report.id, companyId, lastRunAt: report.lastRunAt }, data: { lastRunAt: now } });
    if (!claimed.count) continue;

    const config = storedConfig(report.dataset, report.configJson);
    if (!config) {
      result.invalid++;
      await notifyUsers(db, [report.createdById], { title: "A scheduled report could not run", body: "Its definition no longer matches the report builder; open it, check it and save it again.", link: `/reports/builder?report=${report.id}` });
      continue;
    }
    result.ran++;
    const recipientIds = jsonStringList(report.recipientIds);
    const sessions = await reportSessions(db, companyId, recipientIds);
    let made = 0, skipped = 0, failed = 0;
    for (const recipientId of recipientIds) {
      const session = sessions.get(recipientId);
      try {
        const access = session ? await datasetAccess(session, config.dataset, "reports.view") : null;
        if (!session || !access || deniedFields(config, access).length) { skipped++; continue; }
        const output = await runReport({ session, access, config, client: db, now, limit: ROW_CAP });
        const snapshot = await db.reportSnapshot.create({
          data: { reportId: report.id, companyId, runById: session.sub, rowCount: output.rowCount, content: reportCsv(output), generatedAt: now, expiresAt },
          select: { id: true },
        });
        await notifyUsers(db, [session.sub], {
          title: `Report ready: ${report.name}`.slice(0, 200),
          body: `${output.rowCount} row${output.rowCount === 1 ? "" : "s"}${output.truncated ? ` (cut at ${ROW_CAP})` : ""}. Download it within ${SNAPSHOT_TTL_DAYS} days.`,
          link: `/reports/builder?report=${report.id}&snapshot=${snapshot.id}`,
        });
        made++;
      } catch (error) {
        failed++;
        logError("scheduled-reports", error, { reportId: report.id });
      }
    }
    // Nothing delivered and only errors: release the claim so the next run retries.
    if (!made && failed) await db.savedReport.updateMany({ where: { id: report.id, lastRunAt: now }, data: { lastRunAt: report.lastRunAt } });
    if (skipped) {
      await notifyUsers(db, [report.createdById], {
        title: `Scheduled report "${report.name}"`.slice(0, 200),
        body: `${skipped} recipient${skipped === 1 ? " was" : "s were"} skipped: they cannot see this report's data.`,
        link: `/reports/builder?report=${report.id}`,
      });
    }
    await writeAudit({ companyId, userId: report.createdById, action: "REPORT_SCHEDULE_RUN", entity: "SavedReport", entityId: report.id, meta: { snapshots: made, skipped, failed } }, db)
      .catch((error) => logError("audit", error, { action: "REPORT_SCHEDULE_RUN" }));
    result.snapshots += made; result.skipped += skipped; result.failed += failed;
  }

  // Expired snapshots: drop the data now (download answers 410), the row later.
  result.expired = (await db.reportSnapshot.updateMany({ where: { companyId, expiresAt: { lte: now }, NOT: { content: "" } }, data: { content: "" } })).count;
  result.purged = (await db.reportSnapshot.deleteMany({ where: { companyId, expiresAt: { lt: new Date(now.getTime() - SNAPSHOT_PURGE_DAYS * 86_400_000) } } })).count;
  return result;
}

export default registerJob({
  name: "scheduled-reports",
  label: "Scheduled reports",
  perCompany: true,
  timeoutMinutes: 30,
  run: ({ db, companyId, now }) => runScheduledReports(db, companyId!, now),
});
