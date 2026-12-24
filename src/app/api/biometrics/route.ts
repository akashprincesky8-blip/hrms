import { z } from "zod";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { averageDescriptor } from "@/lib/biometrics";
import { allOf, approverEmployeeWhere } from "@/lib/plant-scope";

/**
 * Face enrolment and enrolment status.
 *
 * Privacy model: descriptors are stored, never images, and are never returned
 * by any read endpoint (the kiosk roster is device-key only). An employee may
 * enrol their own face once (re-enrolling needs an HR/Admin reset); enrolling
 * *someone else* is Admin-only and audited,
 * with the consent text stored next to the template. HR/Admin limited to some
 * plants only see and act on employees of those plants.
 */
const sample = z.array(z.number().min(-2).max(2)).length(128);
const enrollSchema = z.object({
  action: z.literal("enroll"),
  employeeCode: z.string().trim().min(1).optional(),
  samples: z.array(sample).min(3).max(8),
  quality: z.number().min(35).max(100),
  /** Explicit, documented consent captured before enrollment. */
  consent: z.literal(true),
  consentText: z.string().trim().min(10).max(500),
  self: z.boolean().optional(),
});
const revokeSchema = z.object({
  action: z.literal("revoke"),
  /** Omit for your own face; HR/Admin pass the employee id. */
  employeeId: z.string().min(1).optional(),
  reason: z.string().trim().min(3).max(300).optional(),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  const parsed = z.union([enrollSchema, revokeSchema]).safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Capture at least three clear samples and record consent");
  const d = parsed.data;

  if (d.action === "revoke") {
    // An employee may always withdraw their own biometric consent (DPDP-style
    // erasure); HR/Admin may revoke on company grounds.
    const targetId = d.employeeId ?? session.employeeId;
    if (!targetId) throw new ApiError(400, "Employee not specified");
    const self = targetId === session.employeeId;
    if (!self && !["ADMIN", "HR"].includes(session.role)) throw new ApiError(403, "Only HR or Admin can remove another employee's face");
    const employee = await db.employee.findFirst({
      where: self ? { id: targetId, companyId: session.companyId } : allOf({ id: targetId, companyId: session.companyId }, await approverEmployeeWhere(session)),
      select: { id: true },
    });
    if (!employee) throw new ApiError(404, "Employee not found");
    const active = await db.faceTemplate.findFirst({ where: { companyId: session.companyId, employeeId: employee.id, status: "ACTIVE" } });
    if (!active) throw new ApiError(404, "No active face enrolment");
    await db.faceTemplate.update({ where: { id: active.id }, data: { status: "REVOKED", revokedAt: new Date(), revokedBy: session.sub } });
    await writeAudit({
      companyId: session.companyId,
      userId: session.sub,
      action: "FACE_TEMPLATE_REVOKED",
      entity: "FaceTemplate",
      entityId: active.id,
      meta: { reason: d.reason ?? (self ? "employee withdrew consent" : "removed by HR"), self },
    });
    return Response.json({ ok: true });
  }

  const employee = d.self
    ? session.employeeId
      ? await db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { id: true } })
      : null
    : await db.employee.findFirst({
        where: allOf(
          { companyId: session.companyId, employeeCode: d.employeeCode ?? "", status: { in: ["ACTIVE", "ON_LEAVE"] } },
          await approverEmployeeWhere(session),
        ),
        select: { id: true },
      });
  if (!employee) throw new ApiError(404, "Select an active employee of this company");

  // Enrolling someone else is sensitive: only Admin may do it, and the action
  // always records who ran the enrolment.
  if (!d.self && session.role !== "ADMIN") throw new ApiError(403, "Only an administrator can enrol another employee's face");
  if (!d.self && employee.id === session.employeeId) throw new ApiError(400, "Use self-enrolment for your own face");

  // Self-enrolment is for a first enrolment only. Replacing a face (or
  // re-enrolling after withdrawing consent) needs HR/Admin to reset it first,
  // so nobody can swap in a coworker's face to have them punch on their behalf.
  if (d.self) {
    const last = await db.faceTemplate.findFirst({
      where: { companyId: session.companyId, employeeId: employee.id },
      orderBy: { enrolledAt: "desc" },
      select: { status: true, revokedBy: true },
    });
    const resetByHr = last?.status === "REVOKED" && !!last.revokedBy && last.revokedBy !== session.sub;
    if (last && !resetByHr) {
      throw new ApiError(403, "Your face is already enrolled. Ask HR to reset it before enrolling again.");
    }
  }

  const vector = averageDescriptor(d.samples);
  const existing = await db.faceTemplate.findFirst({ where: { companyId: session.companyId, employeeId: employee.id, status: "ACTIVE" } });
  const consentJson = { accepted: true, text: d.consentText, by: session.sub, at: new Date().toISOString(), employeeId: employee.id, self: !!d.self };
  const created = await db.$transaction(async (tx) => {
    if (existing) {
      await tx.faceTemplate.update({ where: { id: existing.id }, data: { status: "REPLACED", revokedAt: new Date(), revokedBy: session.sub } });
    }
    const template = await tx.faceTemplate.create({
      data: {
        companyId: session.companyId,
        employeeId: employee.id,
        templateId: randomUUID(),
        vector,
        samples: d.samples.length,
        quality: d.quality,
        enrolledBy: session.sub,
        consentJson,
      },
    });
    await writeAudit({
      companyId: session.companyId,
      userId: session.sub,
      action: "FACE_TEMPLATE_ENROLLED",
      entity: "FaceTemplate",
      entityId: template.id,
      meta: { employeeId: employee.id, samples: d.samples.length, quality: d.quality, replaced: existing?.id ?? null },
    }, tx);
    return template;
  });
  const visible = await db.employee.findFirst({
    where: { id: employee.id, companyId: session.companyId },
    select: { employeeCode: true, firstName: true, lastName: true },
  });
  return Response.json({ ok: true, templateId: created.templateId, employee: visible, samples: created.samples });
});

/**
 * Enrolment status only — descriptors never leave the server.
 *
 * HR/Admin get the full status board (who is enrolled, who keeps failing) so
 * nobody has to be told at the door that their face is missing. An employee
 * asking for themselves gets just their own status (`?self=1`).
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  const selfOnly = url.searchParams.get("self") === "1" || !["ADMIN", "HR"].includes(session.role);

  if (selfOnly) {
    const template = await db.faceTemplate.findFirst({
      where: { companyId: session.companyId, employeeId: session.employeeId ?? "", status: "ACTIVE" },
      select: { templateId: true, samples: true, quality: true, enrolledAt: true },
    });
    const failures = await db.faceAttempt.count({
      where: { companyId: session.companyId, employeeId: session.employeeId ?? "", outcome: "NO_MATCH", createdAt: { gte: new Date(Date.now() - 7 * 86400000) } },
    });
    return Response.json({
      self: true,
      enrolled: !!template,
      enrolledAt: template?.enrolledAt ?? null,
      samples: template?.samples ?? 0,
      failedLastWeek: failures,
      enrolments: [],
      supervisors: [],
    });
  }

  const visible = await approverEmployeeWhere(session);
  const employees = await db.employee.findMany({
    where: allOf({ companyId: session.companyId, status: { in: ["ACTIVE", "ON_LEAVE"] } }, visible),
    select: {
      id: true,
      employeeCode: true,
      firstName: true,
      lastName: true,
      department: { select: { name: true } },
      faceTemplates: { where: { status: "ACTIVE" }, select: { enrolledAt: true }, take: 1 },
    },
    orderBy: { firstName: "asc" },
    take: 1000,
  });
  const failures = await db.faceAttempt.groupBy({
    by: ["employeeId"],
    where: {
      companyId: session.companyId, outcome: "NO_MATCH", createdAt: { gte: new Date(Date.now() - 7 * 86400000) },
      // Plant-limited HR: failures of their own plants' employees only.
      ...(Object.keys(visible).length ? { employeeId: { in: employees.map((e) => e.id) } } : {}),
    },
    _count: { _all: true },
  });
  const failureMap = new Map(failures.map((f) => [f.employeeId, f._count._all]));
  const supervisors = await db.user.findMany({
    where: { companyId: session.companyId, isActive: true, role: { in: ["ADMIN", "HR", "MANAGER"] } },
    select: { id: true, role: true, employee: { select: { firstName: true, lastName: true } }, email: true },
    take: 200,
  });
  const failedLastWeek = failures.reduce((sum, f) => sum + f._count._all, 0);
  return Response.json({
    self: false,
    enrolments: employees.map((e) => ({
      employeeId: e.id,
      employeeCode: e.employeeCode,
      name: `${e.firstName} ${e.lastName}`,
      department: e.department?.name ?? null,
      enrolled: e.faceTemplates.length > 0,
      templateCreatedAt: e.faceTemplates[0]?.enrolledAt ?? null,
      failedLastWeek: failureMap.get(e.id) ?? 0,
    })),
    supervisors: supervisors.map((s) => ({
      id: s.id,
      name: s.employee ? `${s.employee.firstName} ${s.employee.lastName}` : s.email,
      role: s.role,
    })),
    failedLastWeek,
  });
});
