import { z } from "zod";
import type { Prisma, SeparationStage, SeparationType } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { plantIdsFor } from "@/lib/plant-scope";
import { lifecycleMap, OPEN_STAGES } from "@/lib/lifecycle";
import { createSeparation, HR_TYPES, noticeDaysPending, noticesOf, shortfallOf, TYPE_LABELS } from "@/lib/handlers/separation";
import { employeeSelect, employeesFor, isHr, visibleEmployees } from "./_lib";

const STAGES = ["REQUESTED", "NOTICE", "RELIEVED", "CLOSED", "WITHDRAWN"] as const;
const TYPES = ["RESIGNATION", "TERMINATION", "RETIREMENT", "ABSCONDING", "END_OF_CONTRACT", "DEATH", "MUTUAL"] as const;
const TABS: Record<string, Prisma.SeparationWhereInput> = {
  open: { stage: "REQUESTED", type: { not: "ABSCONDING" } },
  notice: { stage: "NOTICE" },
  absconding: { type: "ABSCONDING", stage: { in: OPEN_STAGES } },
  done: { stage: { in: ["RELIEVED", "CLOSED", "WITHDRAWN"] } },
};

/** List separations the viewer may see, filtered by tab, stage, type, plant or search. */
export const GET = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const url = new URL(req.url);
  const tab = url.searchParams.get("tab") || "";
  const stage = url.searchParams.get("stage") || "";
  const type = url.searchParams.get("type") || "";
  const locationId = url.searchParams.get("locationId") || "";
  const q = url.searchParams.get("q")?.trim() || "";
  if (tab && !TABS[tab]) return jsonError("tab must be one of open, notice, absconding, done");
  if (stage && !(STAGES as readonly string[]).includes(stage)) return jsonError(`stage must be one of ${STAGES.join(", ")}`);
  if (type && !(TYPES as readonly string[]).includes(type)) return jsonError(`type must be one of ${TYPES.join(", ")}`);

  const employeeWhere: Prisma.EmployeeWhereInput = {
    AND: [
      await visibleEmployees(session),
      ...(locationId ? [{ locationId }] : []),
      ...(q ? [{ OR: [{ firstName: { contains: q, mode: "insensitive" as const } }, { lastName: { contains: q, mode: "insensitive" as const } }, { employeeCode: { contains: q, mode: "insensitive" as const } }] }] : []),
    ],
  };
  const rows = await db.separation.findMany({
    where: { companyId: session.companyId, employee: employeeWhere, ...(tab ? TABS[tab] : {}), ...(stage ? { stage: stage as SeparationStage } : {}), ...(type ? { type: type as SeparationType } : {}) },
    include: { employee: { select: employeeSelect } },
    orderBy: { createdAt: "desc" },
    take: 500,
  });
  const lifecycles = await lifecycleMap(db, rows.map((r) => r.employee));
  const approvalIds = rows.map((r) => r.approvalRequestId).filter((id): id is string => !!id);
  const approvals = approvalIds.length ? await db.approvalRequest.findMany({ where: { id: { in: approvalIds }, companyId: session.companyId }, select: { id: true, status: true, module: true } }) : [];
  const settlements = isHr(session) && rows.length ? await db.exitCase.findMany({
    where: { employeeId: { in: rows.map((r) => r.employeeId) }, employee: { companyId: session.companyId } },
    select: { id: true, employeeId: true, status: true, lastDay: true }, orderBy: { createdAt: "desc" },
  }) : [];
  const separations = rows.map(({ stepsJson, employee, ...s }) => ({
    ...s,
    reason: isHr(session) || employee.id === session.employeeId ? s.reason : undefined,
    typeLabel: TYPE_LABELS[s.type],
    employee: { ...employee, userId: undefined },
    lifecycle: lifecycles.get(employee.id) ?? "Live",
    noticeShortfallDays: shortfallOf(s),
    noticesRecorded: noticesOf({ stepsJson }).length,
    noticeDaysPending: noticeDaysPending({ stepsJson }),
    approval: approvals.find((a) => a.id === s.approvalRequestId) ?? null,
    settlement: settlements.find((x) => x.employeeId === employee.id) ?? null,
  }));

  // Self-service: may the viewer resign now?
  const me = session.employeeId ? await db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { id: true, status: true, noticePeriodDays: true } }) : null;
  const myOpen = me ? await db.separation.findFirst({ where: { employeeId: me.id, stage: { in: OPEN_STAGES } }, select: { id: true, type: true, stage: true } }) : null;
  const plantIds = isHr(session) ? await plantIdsFor(session) : [];
  const locations = isHr(session) ? await db.location.findMany({ where: { companyId: session.companyId, ...(plantIds ? { id: { in: plantIds } } : {}) }, select: { id: true, name: true }, orderBy: { name: "asc" } }) : [];
  return Response.json({
    separations, locations,
    viewer: { role: session.role, sub: session.sub, employeeId: session.employeeId ?? null, hr: isHr(session), admin: session.role === "ADMIN",
      canResign: !!me && me.status !== "EXITED" && !myOpen, myOpen, myNoticePeriodDays: me?.noticePeriodDays ?? null },
  });
});

const text = (max: number) => z.string().trim().min(1).max(max);
const createSchema = z.discriminatedUnion("action", [
  // Employee self-service.
  z.object({ action: z.literal("resign"), reason: text(1000), requestedLastDay: dateOnlySchema.optional() }),
  // HR / ADMIN.
  z.object({ action: z.literal("initiate"), employeeId: text(64), type: z.enum(HR_TYPES), reason: text(1000),
    noticeDays: z.number().int().min(0).max(365).optional(), noticeStart: dateOnlySchema.optional() }),
  z.object({ action: z.literal("absconding"), employeeId: text(64), absentSince: dateOnlySchema, reason: text(1000),
    noticeDays: z.number().int().min(0).max(365).optional() }),
]);

export const POST = handle(async (req) => {
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the separation details"));
  const d = parsed.data;
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  let employeeId: string;
  if (d.action === "resign") {
    if (!session.employeeId) return jsonError("Your login is not linked to an employee record", 403);
    employeeId = session.employeeId;
  } else {
    // Needs separations.initiate / separations.absconding covering the employee (scope + plants).
    const scope = await employeesFor(session, d.action === "absconding" ? "separations.absconding" : "separations.initiate");
    const visible = await db.employee.findFirst({ where: { AND: [{ id: d.employeeId }, scope] }, select: { id: true } });
    if (!visible) return jsonError("Employee not found", 404);
    employeeId = visible.id;
  }
  const separation = await db.$transaction((tx) => createSeparation(tx, session, {
    employeeId,
    type: d.action === "resign" ? "RESIGNATION" : d.action === "absconding" ? "ABSCONDING" : d.type,
    reason: d.reason,
    noticeDays: d.action === "resign" ? null : d.noticeDays,
    noticeStart: d.action === "initiate" ? d.noticeStart : null,
    requestedLastDay: d.action === "resign" ? d.requestedLastDay : null,
    absentSince: d.action === "absconding" ? d.absentSince : null,
  }));
  return Response.json({ separation }, { status: 201 });
});
