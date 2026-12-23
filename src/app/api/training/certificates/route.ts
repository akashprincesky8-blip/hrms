import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { certificateState, type CertificateState } from "@/lib/training";
import { employeeSelect, optionalAccess, serializeCertificate, serializeEmployee, trainingClock } from "../_lib";

const STATES: CertificateState[] = ["VALID", "DUE", "EXPIRED", "SUPERSEDED"];

/**
 * Certificates the viewer may see (training.view). Current ones by default;
 * `history=1` adds superseded ones. `view=mine` = the viewer's own.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const view = await optionalAccess(session, "training.view") ?? await optionalAccess(session, "training.manage");
  if (!view) await requirePermission(session, "training.view", "OWN");
  const url = new URL(req.url);
  const mine = url.searchParams.get("view") === "mine";
  const history = url.searchParams.get("history") === "1";
  const programId = url.searchParams.get("programId") || "";
  const employeeId = url.searchParams.get("employeeId") || "";
  const state = url.searchParams.get("state") || "";
  if (state && !(STATES as string[]).includes(state)) return jsonError(`state must be one of ${STATES.join(", ")}`);
  const employee: Prisma.EmployeeWhereInput = mine ? { id: session.employeeId ?? "", companyId: session.companyId } : view!.employees;
  const rows = await db.trainingCertificate.findMany({
    where: { companyId: session.companyId, employee, ...(history || state === "SUPERSEDED" ? {} : { supersededAt: null }), ...(programId ? { programId } : {}), ...(employeeId ? { employeeId } : {}) },
    include: { employee: { select: employeeSelect } },
    orderBy: [{ certifiedOn: "desc" }, { createdAt: "desc" }],
    take: 2000,
  });
  const { today, leadDays } = await trainingClock(session.companyId);
  const programs = await db.trainingProgram.findMany({ where: { companyId: session.companyId, id: { in: [...new Set(rows.map((r) => r.programId))] } }, select: { id: true, title: true, validityMonths: true } });
  const certificates = rows
    .filter((c) => !state || certificateState(c, today, leadDays) === state)
    .map((c) => ({ ...serializeCertificate(c, today, leadDays), employee: serializeEmployee(c.employee), program: programs.find((p) => p.id === c.programId) ?? null }));
  return Response.json({ certificates, leadDays });
});
