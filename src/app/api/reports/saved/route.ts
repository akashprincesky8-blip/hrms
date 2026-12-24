import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { jsonStringList, requireReportAccess } from "@/lib/report-builder";
import { checkSchedule, parseConfig, recipientWarnings, reportView, requireReportsAccess, savedReportSchema, storableConfig } from "./_lib";

/**
 * Saved reports.
 *
 * GET              reports I own, shared with my role, or scheduled to me
 *                  (reports.view or reports.build).
 * GET ?recipients=1 people who may be picked as schedule recipients (reports.build).
 * POST             save { name, config, sharedRoles, frequency, scheduleDay, recipientIds }
 *                  (reports.build; the author must be able to run the config).
 *
 * Sharing never widens access: a shared report runs with the RUNNER's
 * permissions, a scheduled one with each RECIPIENT's.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  if (url.searchParams.get("recipients") === "1") {
    await requirePermission(session, "reports.build");
    const users = await db.user.findMany({
      where: { companyId: session.companyId, isActive: true, role: { in: ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] } },
      select: { id: true, email: true, role: true, employee: { select: { firstName: true, lastName: true, employeeCode: true } } },
      orderBy: { email: "asc" }, take: 2000,
    });
    return Response.json({
      users: users.map((u) => ({ id: u.id, role: u.role, email: u.email, name: u.employee ? `${u.employee.firstName} ${u.employee.lastName}` : u.email, employeeCode: u.employee?.employeeCode ?? null })),
    });
  }
  const { build } = await requireReportsAccess(session);
  const reports = await db.savedReport.findMany({
    where: { companyId: session.companyId, OR: [{ createdById: session.sub }, { sharedRoles: { array_contains: [session.role] } }, { recipientIds: { array_contains: [session.sub] } }] },
    orderBy: [{ name: "asc" }], take: 500,
  });
  return Response.json({ reports: reports.map((r) => reportView(session, r)), canBuild: build !== "NONE" });
});

export const POST = handle(async (req) => {
  const session = await requireAuth();
  await requirePermission(session, "reports.build");
  const parsed = savedReportSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the report details"));
  const config = parseConfig(parsed.data.config);
  if (!config.success) return jsonError(issueMessage(config.error, "Check the report configuration"));
  // The author must be able to run what they save (pay fields included).
  await requireReportAccess(session, config.data, "reports.build");
  const schedule = await checkSchedule(session, parsed.data);
  const report = await db.savedReport.create({
    data: {
      companyId: session.companyId, name: parsed.data.name, dataset: config.data.dataset, configJson: storableConfig(config.data),
      sharedRoles: parsed.data.sharedRoles, ...schedule, createdById: session.sub,
    },
  });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "REPORT_SAVED", entity: "SavedReport", entityId: report.id, meta: { dataset: report.dataset, frequency: report.frequency, sharedRoles: jsonStringList(report.sharedRoles), recipients: jsonStringList(report.recipientIds).length } });
  return Response.json({ report: reportView(session, report), warnings: await recipientWarnings(session.companyId, config.data, schedule.recipientIds) }, { status: 201 });
});
