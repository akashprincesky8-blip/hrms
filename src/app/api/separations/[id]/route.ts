import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { approvalHistory, approvalPeople } from "@/lib/approvals";
import { lifecycleMap } from "@/lib/lifecycle";
import {
  NOTICE_STEPS, SEPARATION_ENTITY, TYPE_LABELS, declareAbsconding, noticeDaysPending, noticesOf, readTimeline, recordAbscondingNotice,
  relieveSeparation, shortfallOf, updateNoticeTerms, withdrawSeparation,
} from "@/lib/handlers/separation";
import { employeeSelect, employeesFor, isHr, visibleEmployees } from "../_lib";
import type { Permission } from "@/lib/permissions";

type Ctx = { params: Promise<{ id: string }> };

async function findIn(id: string, session: { companyId: string }, employee: Prisma.EmployeeWhereInput) {
  return db.separation.findFirst({
    where: { id, companyId: session.companyId, employee },
    include: { employee: { select: employeeSelect } },
  });
}

async function findVisible(id: string, session: Parameters<typeof visibleEmployees>[0]) {
  return findIn(id, session, await visibleEmployees(session));
}

/** One case with its timeline, approval history and settlement. */
export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const { id } = await ctx.params;
  const separation = await findVisible(id, session);
  if (!separation) return jsonError("Separation not found", 404);
  const hr = isHr(session);
  const own = separation.employeeId === session.employeeId;
  const timeline = readTimeline(separation.stepsJson);
  const approvals = await approvalHistory(session.companyId, SEPARATION_ENTITY, id);
  const people = await approvalPeople(session.companyId, [
    separation.createdById, separation.decidedById, ...timeline.map((s) => s.by),
    ...approvals.flatMap((a) => [a.requesterUserId, ...a.actions.map((x) => x.actorUserId)]),
  ]);
  const settlement = hr ? await db.exitCase.findFirst({ where: { employeeId: separation.employeeId, employee: { companyId: session.companyId } }, orderBy: { createdAt: "desc" }, select: { id: true, status: true, lastDay: true, paidOn: true } }) : null;
  const lifecycle = (await lifecycleMap(db, [separation.employee])).get(separation.employeeId);
  const { stepsJson: _steps, ...rest } = separation;
  void _steps;
  // HR's notes and notice references are for HR and the employee concerned.
  const detailed = hr || own;
  return Response.json({
    separation: {
      ...rest, reason: detailed ? rest.reason : undefined, typeLabel: TYPE_LABELS[rest.type], lifecycle,
      employee: { ...rest.employee, userId: undefined },
      noticeShortfallDays: shortfallOf(rest), noticesRecorded: noticesOf(separation).length, noticeDaysPending: noticeDaysPending(separation),
    },
    timeline: timeline.map((s) => ({ ...s, note: detailed ? s.note : undefined, ref: detailed ? s.ref : undefined, byName: s.by ? people[s.by]?.name ?? null : null })),
    approvals: approvals.map((a) => ({ id: a.id, module: a.module, status: a.status, createdAt: a.createdAt, decidedAt: a.decidedAt,
      actions: a.actions.map((x) => ({ decision: x.decision, comment: detailed ? x.comment : null, createdAt: x.createdAt, by: people[x.actorUserId]?.name ?? null })) })),
    settlement,
  });
});

const text = (max: number) => z.string().trim().min(1).max(max);
const days = z.number().int().min(0).max(365);
const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("terms"), noticeDays: days.optional(), noticeWaivedDays: days.optional(), noticeStart: dateOnlySchema.optional(), note: z.string().trim().max(500).optional() }),
  z.object({ action: z.literal("notice"), step: z.enum(NOTICE_STEPS), on: dateOnlySchema, ref: text(200) }),
  z.object({ action: z.literal("declare"), lastDay: dateOnlySchema.optional(), note: z.string().trim().max(500).optional() }),
  z.object({ action: z.literal("withdraw"), reason: text(1000) }),
  z.object({ action: z.literal("relieve"), actualLastDay: dateOnlySchema, noticeWaivedDays: days.optional(), note: z.string().trim().max(500).optional() }),
]);

/**
 * Case actions, each needing its permission over the employee (scope and
 * plants, checked on the case's employee):
 *   terms     separations.initiate (absconding case: separations.absconding)
 *   notice, declare  separations.absconding
 *   relieve   separations.relieve
 *   withdraw  the employee (own resignation), or separations.initiate
 *             (absconding case: separations.absconding)
 * Never on one's own case, except withdrawing one's own resignation.
 */
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const parsed = actionSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the separation details"));
  const d = parsed.data;
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const { id } = await ctx.params;
  const seen = await findVisible(id, session);
  if (!seen) return jsonError("Separation not found", 404);
  const own = seen.employeeId === session.employeeId;
  if (d.action !== "withdraw" && own) {
    return jsonError("Your own separation is handled by another HR user or administrator", 403);
  }
  const absconding = seen.type === "ABSCONDING";
  const permission: Permission | null =
    d.action === "relieve" ? "separations.relieve"
      : d.action === "notice" || d.action === "declare" ? "separations.absconding"
        : d.action === "withdraw" && own && seen.type === "RESIGNATION" ? null
          : absconding ? "separations.absconding" : "separations.initiate";
  // The action's own scope must cover this employee (404 like an unseen case).
  if (permission && !(await findIn(id, session, await employeesFor(session, permission)))) return jsonError("Separation not found", 404);
  const result = await db.$transaction(async (tx) => {
    switch (d.action) {
      case "terms": return { separation: await updateNoticeTerms(tx, session, id, d) };
      case "notice": return { separation: await recordAbscondingNotice(tx, session, id, d) };
      case "declare": return { separation: await declareAbsconding(tx, session, id, d) };
      case "withdraw": return { separation: await withdrawSeparation(tx, session, id, d.reason, { hr: permission != null }) };
      case "relieve": return relieveSeparation(tx, session, id, d);
    }
  });
  return Response.json(result);
});
