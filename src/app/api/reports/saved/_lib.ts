import { z } from "zod";
import type { Prisma, Role, SavedReport } from "@prisma/client";
import { db } from "@/lib/db";
import { CSV_BOM } from "@/lib/client";
import { ApiError } from "@/lib/errors";
import { permissionScope } from "@/lib/permissions";
import {
  csvFileName, DATASETS, datasetAccess, deniedFields, jsonStringList, reportConfigSchema, reportCsv, reportSessions, storedConfig,
  type ReportConfig, type ReportResult, type ReportSession,
} from "@/lib/report-builder";

/** Roles a saved report may be shared with (labour-provider logins never get reports). */
export const SHAREABLE_ROLES = ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] as const satisfies readonly Role[];
export const MAX_RECIPIENTS = 50;

/** CSV download of a result (UTF-8 BOM for Excel; formula cells neutralised in reportCsv). */
export function csvResponse(result: Pick<ReportResult, "columns" | "rows" | "truncated">, name: string) {
  return new Response(CSV_BOM + reportCsv(result), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${csvFileName(name)}"`,
      "Cache-Control": "no-store",
      "X-Report-Truncated": result.truncated ? "1" : "0",
    },
  });
}

/** Stored CSV text (a snapshot) as a download. */
export function csvTextResponse(content: string, name: string) {
  return new Response(CSV_BOM + content, {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${csvFileName(name)}"`, "Cache-Control": "no-store" },
  });
}

/** Optional preview limit from a request body. */
export const limitSchema = z.number().int().min(1).max(10_000).optional();

/** The config of a saved report, or 409 when the registry no longer accepts it. */
export function configOf(report: Pick<SavedReport, "dataset" | "configJson">): ReportConfig {
  const config = storedConfig(report.dataset, report.configJson);
  if (!config) throw new ApiError(409, "This saved report no longer matches the report builder; edit and save it again");
  return config;
}

/** What is stored in configJson: the config without its dataset (kept in its own column). */
export function storableConfig(config: ReportConfig): Prisma.InputJsonValue {
  const { dataset: _dataset, ...rest } = config;
  void _dataset;
  return JSON.parse(JSON.stringify(rest)) as Prisma.InputJsonValue;
}

/** A saved report of the company the session may open: its owner, a role it is shared with, or a schedule recipient. */
export async function loadVisibleReport(session: ReportSession, id: string) {
  const report = await db.savedReport.findFirst({ where: { id, companyId: session.companyId } });
  if (!report || (report.createdById !== session.sub && !jsonStringList(report.sharedRoles).includes(session.role) && !jsonStringList(report.recipientIds).includes(session.sub))) throw new ApiError(404, "Report not found");
  return report;
}

/** The owner edits; an administrator may also edit or delete any report of the company. */
export function canEdit(session: ReportSession, report: Pick<SavedReport, "createdById">) {
  return report.createdById === session.sub || session.role === "ADMIN";
}

/** 403 unless the session may list saved reports (reports.view or reports.build). */
export async function requireReportsAccess(session: ReportSession) {
  const [view, build] = await Promise.all([permissionScope(session, "reports.view"), permissionScope(session, "reports.build")]);
  if (view === "NONE" && build === "NONE") throw new ApiError(403, "You do not have permission for this action");
  return { view, build };
}

export const scheduleSchema = z.object({
  frequency: z.enum(["NONE", "DAILY", "WEEKLY", "MONTHLY"]).default("NONE"),
  scheduleDay: z.number().int().min(0).max(28).nullable().optional(),
  recipientIds: z.array(z.string().min(1).max(64)).max(MAX_RECIPIENTS).default([]),
});

export const savedReportSchema = z.object({
  name: z.string().trim().min(1, "Give the report a name").max(120),
  config: z.unknown(),
  sharedRoles: z.array(z.enum(SHAREABLE_ROLES)).max(SHAREABLE_ROLES.length).default([]),
}).extend(scheduleSchema.shape).strict();

/** Validate a config body field with the registry. */
export function parseConfig(value: unknown) {
  return reportConfigSchema.safeParse(value);
}

/**
 * Normalised schedule: WEEKLY needs a weekday 0-6 (Sunday = 0), MONTHLY a day
 * 1-28 (every month has it); recipients must be active users of the company
 * and default to the owner when a schedule has none.
 */
export async function checkSchedule(session: ReportSession, input: z.infer<typeof scheduleSchema>) {
  const { frequency } = input;
  let scheduleDay: number | null = null;
  if (frequency === "WEEKLY") {
    if (input.scheduleDay == null || input.scheduleDay > 6) throw new ApiError(400, "Weekly reports need a weekday (0 = Sunday to 6 = Saturday)");
    scheduleDay = input.scheduleDay;
  } else if (frequency === "MONTHLY") {
    if (input.scheduleDay == null || input.scheduleDay < 1) throw new ApiError(400, "Monthly reports need a day of the month from 1 to 28");
    scheduleDay = input.scheduleDay;
  }
  let recipientIds = [...new Set(input.recipientIds)];
  if (recipientIds.length) {
    const found = await reportSessions(db, session.companyId, recipientIds);
    if (found.size !== recipientIds.length) throw new ApiError(400, "Recipients must be active users of your company");
  }
  if (frequency !== "NONE" && !recipientIds.length) recipientIds = [session.sub];
  if (frequency === "NONE") recipientIds = [];
  return { frequency, scheduleDay, recipientIds };
}

/** Recipients who could not receive this report today (no access, or pay fields they may not see). */
export async function recipientWarnings(companyId: string, config: ReportConfig, recipientIds: string[]) {
  const sessions = await reportSessions(db, companyId, recipientIds);
  const blocked: string[] = [];
  for (const id of recipientIds) {
    const s = sessions.get(id);
    const access = s ? await datasetAccess(s, config.dataset, "reports.view") : null;
    if (!access || deniedFields(config, access).length) blocked.push(id);
  }
  if (!blocked.length) return [];
  const users = await db.user.findMany({ where: { id: { in: blocked }, companyId }, select: { email: true, employee: { select: { firstName: true, lastName: true } } } });
  const names = users.map((u) => (u.employee ? `${u.employee.firstName} ${u.employee.lastName}` : u.email));
  return [`${names.join(", ")} cannot see this report's data and will be skipped until their access allows it`];
}

/** Public view of a saved report; recipients are shown only to people who may edit. */
export function reportView(session: ReportSession, report: SavedReport) {
  const editable = canEdit(session, report);
  return {
    id: report.id, name: report.name, dataset: report.dataset, datasetLabel: DATASETS[report.dataset as keyof typeof DATASETS]?.label ?? report.dataset,
    config: report.configJson, sharedRoles: jsonStringList(report.sharedRoles), frequency: report.frequency, scheduleDay: report.scheduleDay,
    recipientIds: editable ? jsonStringList(report.recipientIds) : undefined, lastRunAt: report.lastRunAt, createdAt: report.createdAt, updatedAt: report.updatedAt,
    mine: report.createdById === session.sub, canEdit: editable,
  };
}
