import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { companyToday } from "@/lib/approvals";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { assertPayrollOpen } from "@/lib/statutory-rules";
import { dateOnlySchema, monthSchema } from "@/lib/validation";
import { monthEnd, monthStart, parseDateOnly } from "@/lib/utils";
import { MAX_QUANTITY, MEAL_CODE_RE, normalizeMealCode, priceMeal, roundPaise } from "@/lib/canteen";
import { consumptionEmployeeSelect } from "../_lib";
import { employmentProblem } from "./_lib";

const iso = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Canteen consumption for a month (`canteen.view`: employees see their own,
 * HR their plants), with a per-employee summary. `?employeeId=` narrows.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "canteen.view", "OWN");
  const url = new URL(req.url);
  const month = url.searchParams.get("month") || iso(await companyToday(db, session.companyId)).slice(0, 7);
  if (!monthSchema.safeParse(month).success) return jsonError("Month must be in YYYY-MM format");
  const employeeId = url.searchParams.get("employeeId") || "";
  const where: Prisma.CanteenConsumptionWhereInput = {
    companyId: session.companyId,
    date: { gte: monthStart(month), lte: monthEnd(month) },
    employee: { AND: [{ companyId: session.companyId }, await scopedEmployeeWhere(session, scope), ...(employeeId ? [{ id: employeeId }] : [])] },
  };
  const [entries, grouped, total] = await Promise.all([
    db.canteenConsumption.findMany({
      where, orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: 1000,
      include: { employee: { select: consumptionEmployeeSelect }, meal: { select: { name: true } } },
    }),
    db.canteenConsumption.groupBy({ by: ["employeeId"], where, _sum: { amount: true, quantity: true }, _count: { _all: true } }),
    db.canteenConsumption.count({ where }),
  ]);
  const billed = await db.canteenConsumption.groupBy({ by: ["employeeId"], where: { ...where, payslipId: { not: null } }, _sum: { amount: true } });
  const people = grouped.length
    ? await db.employee.findMany({ where: { id: { in: grouped.map((g) => g.employeeId) }, companyId: session.companyId }, select: consumptionEmployeeSelect })
    : [];
  const summary = grouped.map((g) => {
    const amount = roundPaise(Number(g._sum.amount ?? 0));
    const billedAmount = roundPaise(Number(billed.find((b) => b.employeeId === g.employeeId)?._sum.amount ?? 0));
    return { employee: people.find((p) => p.id === g.employeeId) ?? null, entries: g._count._all, meals: g._sum.quantity ?? 0, amount, billed: billedAmount, unbilled: roundPaise(amount - billedAmount) };
  }).sort((a, b) => (a.employee?.employeeCode ?? "").localeCompare(b.employee?.employeeCode ?? ""));

  const record = await permissionScope(session, "canteen.record");
  return Response.json({
    month,
    entries: entries.map((e) => ({
      id: e.id, date: iso(e.date), mealCode: e.mealCode, mealName: e.meal.name, quantity: e.quantity, rate: Number(e.rate), amount: Number(e.amount),
      source: e.source, billed: e.payslipId != null, employee: e.employee,
    })),
    total,
    summary,
    totals: { meals: summary.reduce((s, r) => s + r.meals, 0), amount: roundPaise(summary.reduce((s, r) => s + r.amount, 0)) },
    viewer: { scope, canRecord: record !== "NONE", employeeId: session.employeeId ?? null },
  });
});

const createSchema = z.object({
  employeeId: z.string().trim().min(1, "Choose an employee").max(64),
  date: dateOnlySchema,
  mealCode: z.string().trim().transform(normalizeMealCode).refine((v) => MEAL_CODE_RE.test(v), "Choose a meal"),
  quantity: z.number().int().min(1).max(MAX_QUANTITY, `At most ${MAX_QUANTITY} per entry`).default(1),
});

/** Record one meal entry at the approved rate for the employee's plant on that date. */
export const POST = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "canteen.record", "PLANT");
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the canteen entry"));
  const d = parsed.data;
  const employee = await db.employee.findFirst({
    where: { AND: [{ id: d.employeeId, companyId: session.companyId }, await scopedEmployeeWhere(session, scope)] },
    select: { id: true, locationId: true, dateOfJoining: true, dateOfLeaving: true, status: true },
  });
  if (!employee) return jsonError("Employee not found", 404);
  const today = iso(await companyToday(db, session.companyId));
  const problem = employmentProblem(employee, d.date, today);
  if (problem) return jsonError(problem);
  const date = parseDateOnly(d.date)!;

  const entry = await db.$transaction(async (tx) => {
    await assertPayrollOpen(tx, session.companyId, date, date, "This canteen entry");
    const { meal, rate, amount } = await priceMeal(tx, { companyId: session.companyId, code: d.mealCode, date, locationId: employee.locationId, quantity: d.quantity });
    const created = await tx.canteenConsumption.create({
      data: { companyId: session.companyId, employeeId: employee.id, date, mealId: meal.id, mealCode: d.mealCode, quantity: d.quantity, rate, amount, source: "MANUAL", createdById: session.sub },
    }).catch((error: unknown) => {
      if ((error as { code?: string }).code === "P2002") throw new ApiError(409, `Meal ${d.mealCode} is already recorded for this employee on ${d.date}; delete that entry to record it again`);
      throw error;
    });
    await writeAudit({
      companyId: session.companyId, userId: session.sub, action: "CANTEEN_CONSUMPTION_RECORDED", entity: "CanteenConsumption", entityId: created.id,
      meta: { employeeId: employee.id, date: d.date, mealCode: d.mealCode, quantity: d.quantity, rate, amount },
    }, tx);
    return created;
  });
  return Response.json({ entry: { ...entry, date: iso(entry.date), rate: Number(entry.rate), amount: Number(entry.amount) } }, { status: 201 });
});
