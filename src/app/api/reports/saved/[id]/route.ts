import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { jsonStringList, requireReportAccess, ROW_CAP, runReport } from "@/lib/report-builder";
import {
  canEdit, checkSchedule, configOf, csvResponse, limitSchema, loadVisibleReport, MAX_RECIPIENTS, parseConfig, recipientWarnings, reportView,
  requireReportsAccess, savedReportSchema, SHAREABLE_ROLES, storableConfig,
} from "../_lib";

type Ctx = { params: Promise<{ id: string }> };

/**
 * One saved report.
 *
 * GET     the report and MY snapshots of it (owner, a role it is shared with, or a recipient)
 * PATCH   edit, share or schedule (reports.build; owner or administrator)
 * DELETE  (reports.build; owner or administrator)
 * POST    run it now { limit? } (?format=csv) — with the RUNNER's permissions
 *         through reports.view, whoever saved it.
 */
export const GET = handle<Ctx>(async (_req, { params }) => {
  const session = await requireAuth();
  await requireReportsAccess(session);
  const report = await loadVisibleReport(session, (await params).id);
  const snapshots = await db.reportSnapshot.findMany({
    where: { reportId: report.id, companyId: session.companyId, runById: session.sub },
    select: { id: true, rowCount: true, generatedAt: true, expiresAt: true },
    orderBy: { generatedAt: "desc" }, take: 100,
  });
  const now = new Date();
  return Response.json({ report: reportView(session, report), snapshots: snapshots.map((s) => ({ ...s, expired: s.expiresAt <= now })) });
});

// Explicit (no defaults): a field left out keeps its stored value.
const patchSchema = z.object({
  name: savedReportSchema.shape.name.optional(),
  config: z.unknown().optional(),
  sharedRoles: z.array(z.enum(SHAREABLE_ROLES)).max(SHAREABLE_ROLES.length).optional(),
  frequency: z.enum(["NONE", "DAILY", "WEEKLY", "MONTHLY"]).optional(),
  scheduleDay: z.number().int().min(0).max(28).nullable().optional(),
  recipientIds: z.array(z.string().min(1).max(64)).max(MAX_RECIPIENTS).optional(),
}).strict();

export const PATCH = handle<Ctx>(async (req, { params }) => {
  const session = await requireAuth();
  await requirePermission(session, "reports.build");
  const report = await loadVisibleReport(session, (await params).id);
  if (!canEdit(session, report)) return jsonError("Only the owner can change this report", 403);
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the report details"));
  const input = parsed.data;
  let config = configOf(report);
  if (input.config !== undefined) {
    const next = parseConfig(input.config);
    if (!next.success) return jsonError(issueMessage(next.error, "Check the report configuration"));
    config = next.data;
  }
  // Whoever edits must be able to run the (new) definition themselves.
  await requireReportAccess(session, config, "reports.build");
  const scheduleTouched = input.frequency !== undefined || input.scheduleDay !== undefined || input.recipientIds !== undefined;
  const schedule = scheduleTouched
    ? await checkSchedule(session, {
      frequency: input.frequency ?? report.frequency,
      scheduleDay: input.scheduleDay !== undefined ? input.scheduleDay : report.scheduleDay,
      recipientIds: input.recipientIds ?? jsonStringList(report.recipientIds),
    })
    : null;
  const updated = await db.savedReport.update({
    where: { id: report.id },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.config !== undefined ? { dataset: config.dataset, configJson: storableConfig(config) } : {}),
      ...(input.sharedRoles !== undefined ? { sharedRoles: input.sharedRoles } : {}),
      ...(schedule ?? {}),
    },
  });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "REPORT_UPDATED", entity: "SavedReport", entityId: report.id, meta: { fields: Object.keys(input).slice(0, 10) } });
  return Response.json({ report: reportView(session, updated), warnings: await recipientWarnings(session.companyId, config, jsonStringList(updated.recipientIds)) });
});

export const DELETE = handle<Ctx>(async (_req, { params }) => {
  const session = await requireAuth();
  await requirePermission(session, "reports.build");
  const report = await loadVisibleReport(session, (await params).id);
  if (!canEdit(session, report)) return jsonError("Only the owner can delete this report", 403);
  await db.savedReport.delete({ where: { id: report.id } });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "REPORT_DELETED", entity: "SavedReport", entityId: report.id, meta: { dataset: report.dataset } });
  return Response.json({ ok: true });
});

const runSchema = z.object({ limit: limitSchema }).strict();

export const POST = handle<Ctx>(async (req, { params }) => {
  const session = await requireAuth();
  await requirePermission(session, "reports.view");
  const report = await loadVisibleReport(session, (await params).id);
  const body = runSchema.safeParse((await req.json().catch(() => ({}))) ?? {});
  if (!body.success) return jsonError(`limit must be 1 to ${ROW_CAP}`);
  const config = configOf(report);
  const access = await requireReportAccess(session, config, "reports.view");
  const csv = new URL(req.url).searchParams.get("format") === "csv";
  const result = await runReport({ session, access, config, limit: csv ? ROW_CAP : body.data.limit });
  if (csv) {
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "REPORT_EXPORTED", entity: "SavedReport", entityId: report.id, meta: { dataset: report.dataset, rows: result.rowCount } });
    return csvResponse(result, report.name);
  }
  return Response.json({ ...result, report: reportView(session, report) });
});
