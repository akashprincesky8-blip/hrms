import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { writeAudit } from "@/lib/audit";
import { notifyEmployee, personName } from "@/lib/notify";
import { isDateInLockedPayroll, PAYROLL_LOCKED_MESSAGE } from "@/lib/attendance";
import { plantEmployeeFilter } from "@/lib/plant-scope";
import { swappableDays, SWAP_ENTITY } from "@/lib/handlers/shift-swap";
import { buildCalendar, type CalendarDay } from "@/lib/shift-rotation";
import { companyTodayFor, type Session } from "../_lib";

const person = { select: { id: true, firstName: true, lastName: true, employeeCode: true } } as const;

async function withShifts<T extends { fromShiftTypeId: string | null; toShiftTypeId: string | null; approvalRequestId: string | null }>(companyId: string, rows: T[]) {
  const ids = [...new Set(rows.flatMap((r) => [r.fromShiftTypeId, r.toShiftTypeId]).filter((id): id is string => !!id))];
  const shifts = ids.length ? await db.shiftType.findMany({ where: { id: { in: ids }, companyId }, select: { id: true, code: true, name: true, startTime: true, endTime: true } }) : [];
  const approvals = rows.some((r) => r.approvalRequestId)
    ? await db.approvalRequest.findMany({ where: { companyId, id: { in: rows.map((r) => r.approvalRequestId).filter((id): id is string => !!id) } }, select: { id: true, status: true, currentLevel: true } })
    : [];
  return rows.map((r) => ({
    ...r,
    fromShift: shifts.find((s) => s.id === r.fromShiftTypeId) ?? null,
    toShift: shifts.find((s) => s.id === r.toShiftTypeId) ?? null,
    approval: approvals.find((a) => a.id === r.approvalRequestId) ?? null,
    stage: r.approvalRequestId ? "APPROVAL" : "COLLEAGUE",
  }));
}

/**
 * My swap requests, requests waiting for me, and (ADMIN/HR) recent company swaps.
 * ?view=colleagues&date=YYYY-MM-DD: colleagues at my plant and in my
 * department who could take a swap that day, with their shift and mine
 * (names and shifts only). None when my own day cannot be swapped (leave,
 * week-off, holiday, no shift): `reason` says why.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  if (url.searchParams.get("view") === "colleagues") return colleagues(session, url.searchParams.get("date"));
  const me = session.employeeId ?? "__none__";
  const include = { requester: person, target: person } as const;
  const [mine, toMe, all] = await Promise.all([
    db.shiftSwapRequest.findMany({ where: { companyId: session.companyId, requesterId: me }, include, orderBy: { createdAt: "desc" }, take: 100 }),
    db.shiftSwapRequest.findMany({ where: { companyId: session.companyId, targetId: me }, include, orderBy: { createdAt: "desc" }, take: 100 }),
    ["ADMIN", "HR"].includes(session.role)
      ? db.shiftSwapRequest.findMany({ where: { companyId: session.companyId, requester: { companyId: session.companyId, AND: [await plantEmployeeFilter(session)] } }, include, orderBy: { createdAt: "desc" }, take: 200 })
      : Promise.resolve([]),
  ]);
  return Response.json({ mine: await withShifts(session.companyId, mine), toMe: await withShifts(session.companyId, toMe), all: await withShifts(session.companyId, all) });
});

async function colleagues(session: Session, dateParam: string | null) {
  if (!session.employeeId) return jsonError("Your login is not linked to an employee record", 403);
  const date = dateParam ? parseDateOnly(dateParam) : null;
  if (!date) return jsonError("Choose a date");
  const { settings } = await companyTodayFor(session.companyId);
  const me = await db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { id: true, locationId: true, departmentId: true, defaultShiftId: true } });
  if (!me) return jsonError("Employee not found", 404);
  const mine = (await buildCalendar(session.companyId, [me], date, date, settings.weekOffDay)).get(me.id)?.[0];
  const view = (day: CalendarDay | undefined) => (day ? { status: day.status, shift: day.shift ? { id: day.shift.id, code: day.shift.code, name: day.shift.name } : null } : null);
  if (mine?.status !== "SHIFT") {
    const reason = mine?.status === "LEAVE" ? "You are on approved leave that day" : mine?.status === "HOLIDAY" ? "That day is a holiday" : mine?.status === "WEEK_OFF" ? "That day is your week-off" : "You have no shift that day";
    return Response.json({ me: view(mine), colleagues: [], reason });
  }
  const people = await db.employee.findMany({
    where: { companyId: session.companyId, locationId: me.locationId, departmentId: me.departmentId, status: { not: "EXITED" }, userId: { not: null }, id: { not: me.id } },
    select: { id: true, firstName: true, lastName: true, employeeCode: true, locationId: true, defaultShiftId: true },
    orderBy: { firstName: "asc" },
    take: 500,
  });
  const calendar = await buildCalendar(session.companyId, people, date, date, settings.weekOffDay);
  return Response.json({
    me: view(mine),
    colleagues: people.map((p) => ({ id: p.id, firstName: p.firstName, lastName: p.lastName, employeeCode: p.employeeCode, day: view(calendar.get(p.id)?.[0]) })),
  });
}

const createSchema = z.object({
  targetId: z.string().min(1),
  date: dateOnlySchema,
  reason: z.string().trim().max(500).optional(),
});

const swapParty = { id: true, firstName: true, lastName: true, locationId: true, departmentId: true, defaultShiftId: true, companyId: true, status: true, userId: true } as const;

/** Ask a colleague at the same plant and department to trade shifts on a future date. */
export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("Your login is not linked to an employee record", 403);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid swap request"));
  const d = parsed.data;
  if (d.targetId === session.employeeId) return jsonError("Choose a colleague to swap with");
  const date = parseDateOnly(d.date)!;
  const { today } = await companyTodayFor(session.companyId);
  if (date <= today) return jsonError("Swaps can only be requested for a future date");
  if (await isDateInLockedPayroll(session.companyId, date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
  const [requester, target] = await Promise.all([
    db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: swapParty }),
    db.employee.findFirst({ where: { id: d.targetId, companyId: session.companyId }, select: swapParty }),
  ]);
  if (!requester || !target || target.status === "EXITED") return jsonError("Colleague not found", 404);
  if (requester.locationId !== target.locationId) return jsonError("You can only swap with a colleague at your plant", 409);
  if (requester.departmentId !== target.departmentId) return jsonError("You can only swap with a colleague in your department", 409);
  if (!target.userId) return jsonError(`${personName(target)} has no login to accept the swap`, 409);
  const { mine, theirs } = await swappableDays(db, session.companyId, requester, target, date);

  const swap = await db.$transaction(async (tx) => {
    for (const id of [requester.id, target.id].sort()) await tx.$queryRaw`SELECT id FROM Employee WHERE id = ${id} AND companyId = ${session.companyId} FOR UPDATE`;
    const open = await tx.shiftSwapRequest.count({
      where: { companyId: session.companyId, date, status: "PENDING", OR: [{ requesterId: { in: [requester.id, target.id] } }, { targetId: { in: [requester.id, target.id] } }] },
    });
    if (open) throw new ApiError(409, "A swap for one of you on that date is already pending");
    const created = await tx.shiftSwapRequest.create({
      data: { companyId: session.companyId, requesterId: requester.id, targetId: target.id, date, fromShiftTypeId: mine.shift!.id, toShiftTypeId: theirs.shift!.id, reason: d.reason || null },
    });
    await notifyEmployee(tx, session.companyId, target.id, {
      type: "ATTENDANCE",
      title: `${personName(requester)} asks to swap shifts on ${d.date}`,
      body: `Your ${theirs.shift!.name} for their ${mine.shift!.name}`,
      link: "/shifts?tab=swaps",
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_SWAP_REQUESTED", entity: SWAP_ENTITY, entityId: created.id, meta: { targetId: target.id, date: d.date, fromShiftTypeId: mine.shift!.id, toShiftTypeId: theirs.shift!.id } }, tx);
    return created;
  });
  return Response.json({ swap }, { status: 201 });
});
