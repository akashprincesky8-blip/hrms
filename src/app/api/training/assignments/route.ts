import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { ASSIGNMENT_STATUSES, assignTraining, certificateState, day, retrainingDue } from "@/lib/training";
import { employeeSelect, inScope, optionalAccess, serializeAssignment, serializeEmployee, trainingClock } from "../_lib";

/**
 * Assignments and nominations the viewer may see (training.view scope).
 * `view=mine` lists only the viewer's own.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const view = await optionalAccess(session, "training.view") ?? await optionalAccess(session, "training.manage");
  if (!view) await requirePermission(session, "training.view", "OWN");
  const [manage, nominate] = await Promise.all([optionalAccess(session, "training.manage"), optionalAccess(session, "training.nominate")]);
  const url = new URL(req.url);
  const mine = url.searchParams.get("view") === "mine";
  const status = url.searchParams.get("status") || "";
  const programId = url.searchParams.get("programId") || "";
  const sessionId = url.searchParams.get("sessionId") || "";
  const locationId = url.searchParams.get("locationId") || "";
  const q = url.searchParams.get("q")?.trim() || "";
  if (status && !(ASSIGNMENT_STATUSES as readonly string[]).includes(status)) return jsonError(`status must be one of ${ASSIGNMENT_STATUSES.join(", ")}`);

  const employeeWhere: Prisma.EmployeeWhereInput = {
    AND: [
      mine ? { id: session.employeeId ?? "", companyId: session.companyId } : view!.employees,
      ...(locationId ? [{ locationId }] : []),
      ...(q ? [{ OR: [{ firstName: { contains: q, mode: "insensitive" as const } }, { lastName: { contains: q, mode: "insensitive" as const } }, { employeeCode: { contains: q, mode: "insensitive" as const } }] }] : []),
    ],
  };
  const rows = await db.trainingAssignment.findMany({
    where: { program: { companyId: session.companyId }, employee: employeeWhere, ...(status ? { status } : {}), ...(programId ? { programId } : {}), ...(sessionId ? { sessionId } : {}) },
    include: { employee: { select: employeeSelect }, program: { select: { id: true, title: true, validityMonths: true, isMandatory: true } } },
    orderBy: [{ updatedAt: "desc" }],
    take: 1000,
  });
  const { today, leadDays } = await trainingClock(session.companyId);
  const [sessions, certs, approvals] = rows.length ? await Promise.all([
    db.trainingSession.findMany({ where: { companyId: session.companyId, id: { in: rows.map((r) => r.sessionId).filter((v): v is string => !!v) } }, select: { id: true, startsAt: true, endsAt: true, venue: true, status: true, locationId: true } }),
    db.trainingCertificate.findMany({ where: { companyId: session.companyId, supersededAt: null, OR: rows.map((r) => ({ employeeId: r.employeeId, programId: r.programId })) }, select: { id: true, employeeId: true, programId: true, certificateNo: true, certifiedOn: true, expiresOn: true } }),
    db.approvalRequest.findMany({ where: { companyId: session.companyId, id: { in: rows.map((r) => r.approvalRequestId).filter((v): v is string => !!v) } }, select: { id: true, status: true } }),
  ]) : [[], [], []];
  return Response.json({
    assignments: rows.map((a) => {
      const cert = certs.find((c) => c.employeeId === a.employeeId && c.programId === a.programId) ?? null;
      return {
        ...serializeAssignment(a),
        employee: serializeEmployee(a.employee),
        program: a.program,
        session: sessions.find((s) => s.id === a.sessionId) ?? null,
        approval: approvals.find((x) => x.id === a.approvalRequestId) ?? null,
        certificate: cert ? { id: cert.id, certificateNo: cert.certificateNo, certifiedOn: day(cert.certifiedOn), expiresOn: day(cert.expiresOn), state: certificateState(cert, today, leadDays) } : null,
        retrainDue: a.status === "COMPLETED" && retrainingDue(cert, today, leadDays),
      };
    }),
    viewer: { employeeId: session.employeeId ?? null, scope: view?.scope ?? "OWN", canManage: !!manage, canNominate: !!nominate, leadDays },
  });
});

const schema = z.object({
  programId: z.string().trim().min(1, "Choose a programme").max(64),
  employeeIds: z.array(z.string().trim().min(1).max(64)).min(1, "Choose at least one employee").max(200),
  sessionId: z.string().trim().min(1).max(64).nullable().optional(),
  dueDate: dateOnlySchema.nullable().optional(),
});

/**
 * Assign (training.manage: direct, ASSIGNED) or nominate (training.nominate:
 * NOMINATED, sent to TRAINING_NOMINATION approval) each employee. Employees
 * are handled one by one; the response lists each outcome. When every one
 * fails, the first error is returned.
 */
export const POST = handle(async (req) => {
  const session = await requireAuth();
  const [manage, nominate] = await Promise.all([optionalAccess(session, "training.manage"), optionalAccess(session, "training.nominate")]);
  if (!manage && !nominate) await requirePermission(session, "training.nominate", "OWN");
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the assignment details"));
  const d = parsed.data;
  const ids = [...new Set(d.employeeIds)];
  const results: { employeeId: string; ok: boolean; status?: string; assignmentId?: string; error?: string; code?: number }[] = [];
  for (const employeeId of ids) {
    try {
      const direct = !!manage && await inScope(employeeId, manage.employees);
      if (!direct && !(nominate && await inScope(employeeId, nominate.employees))) throw new ApiError(404, "Employee not found");
      const row = await db.$transaction((tx) => assignTraining(tx, session, {
        programId: d.programId, employeeId, sessionId: d.sessionId ?? null, dueDate: d.dueDate ? parseDateOnly(d.dueDate) : null, direct,
      }));
      results.push({ employeeId, ok: true, status: row.status, assignmentId: row.id });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      results.push({ employeeId, ok: false, error: error.message, code: error.status });
    }
  }
  const failed = results.filter((r) => !r.ok);
  if (failed.length === results.length) return jsonError(failed[0].error!, failed[0].code);
  return Response.json({ results, assigned: results.filter((r) => r.status === "ASSIGNED").length, nominated: results.filter((r) => r.status === "NOMINATED").length, failed: failed.length }, { status: 201 });
});
