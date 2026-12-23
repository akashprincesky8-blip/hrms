import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { companyToday } from "@/lib/approvals";
import { requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { assertPayrollOpen } from "@/lib/statutory-rules";
import { monthEnd, monthStart, parseDateOnly } from "@/lib/utils";
import { MAX_IMPORT_LENGTH, MAX_IMPORT_ROWS, parseCanteenCsv, priceMeal, roundPaise, type CanteenCsvRow } from "@/lib/canteen";
import { employmentProblem } from "../_lib";

/**
 * CSV import of canteen consumption: `employeeCode,date,mealCode,quantity`
 * (quantity optional, default 1; a header line is skipped). Partial: valid
 * rows are saved and every refused row is reported with its line number.
 * Rows of a month whose payroll is processing or done are all refused, as are
 * rows already recorded (same employee, date and meal) or repeated in the file.
 */
const schema = z.object({
  csv: z.string().min(1).max(MAX_IMPORT_LENGTH),
  fileName: z.string().trim().max(200).optional(),
});

type RowError = { line: number; error: string };
const iso = (d: Date) => d.toISOString().slice(0, 10);
const keyOf = (employeeId: string, date: string, mealCode: string) => `${employeeId}|${date}|${mealCode}`;

export const POST = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "canteen.record", "PLANT");
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Choose a CSV file (at most 1 MB)");
  const { rows, errors } = parseCanteenCsv(parsed.data.csv);
  if (rows.length > MAX_IMPORT_ROWS) return jsonError(`A file may hold at most ${MAX_IMPORT_ROWS} rows; split it by date`);
  if (!rows.length) return jsonError(errors.length ? `No valid rows. Line ${errors[0].line}: ${errors[0].error}` : "The file has no rows");

  const codes = [...new Set(rows.map((r) => r.employeeCode))];
  const employees = await db.employee.findMany({
    where: { AND: [{ companyId: session.companyId, employeeCode: { in: codes, mode: "insensitive" } }, await scopedEmployeeWhere(session, scope)] },
    select: { id: true, employeeCode: true, locationId: true, dateOfJoining: true, dateOfLeaving: true },
  });
  const byCode = new Map(employees.map((e) => [e.employeeCode.toUpperCase(), e]));
  const today = iso(await companyToday(db, session.companyId));

  // Row checks that need no transaction; the rest is grouped by month.
  const byMonth = new Map<string, (CanteenCsvRow & { employee: (typeof employees)[number] })[]>();
  const seen = new Set<string>();
  for (const row of rows) {
    const employee = byCode.get(row.employeeCode);
    if (!employee) { errors.push({ line: row.line, error: `Employee ${row.employeeCode} not found` }); continue; }
    if (!parseDateOnly(row.date)) { errors.push({ line: row.line, error: `Date ${row.date} is not a real date` }); continue; }
    const problem = employmentProblem(employee, row.date, today);
    if (problem) { errors.push({ line: row.line, error: problem }); continue; }
    const key = keyOf(employee.id, row.date, row.mealCode);
    if (seen.has(key)) { errors.push({ line: row.line, error: "Repeats an earlier line (same employee, date and meal)" }); continue; }
    seen.add(key);
    const month = row.date.slice(0, 7);
    byMonth.set(month, [...(byMonth.get(month) ?? []), { ...row, employee }]);
  }

  let imported = 0;
  let amount = 0;
  for (const [month, monthRows] of [...byMonth.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const monthErrors: RowError[] = [];
    try {
      const created = await db.$transaction(async (tx) => {
        await assertPayrollOpen(tx, session.companyId, monthStart(month), monthEnd(month), "Importing canteen entries");
        const existing = await tx.canteenConsumption.findMany({
          where: { companyId: session.companyId, employeeId: { in: [...new Set(monthRows.map((r) => r.employee.id))] }, date: { gte: monthStart(month), lte: monthEnd(month) } },
          select: { employeeId: true, date: true, mealCode: true },
        });
        const taken = new Set(existing.map((e) => keyOf(e.employeeId, iso(e.date), e.mealCode)));
        const data: Prisma.CanteenConsumptionCreateManyInput[] = [];
        for (const row of monthRows) {
          if (taken.has(keyOf(row.employee.id, row.date, row.mealCode))) { monthErrors.push({ line: row.line, error: `Meal ${row.mealCode} is already recorded for ${row.employeeCode} on ${row.date}` }); continue; }
          const date = parseDateOnly(row.date)!;
          try {
            const { meal, rate, amount: lineAmount } = await priceMeal(tx, { companyId: session.companyId, code: row.mealCode, date, locationId: row.employee.locationId, quantity: row.quantity });
            data.push({ companyId: session.companyId, employeeId: row.employee.id, date, mealId: meal.id, mealCode: row.mealCode, quantity: row.quantity, rate, amount: lineAmount, source: "IMPORT", createdById: session.sub });
          } catch (error) {
            if (!(error instanceof ApiError)) throw error;
            monthErrors.push({ line: row.line, error: error.message });
          }
        }
        if (data.length) await tx.canteenConsumption.createMany({ data });
        return data;
      });
      imported += created.length;
      amount += created.reduce((s, r) => s + Number(r.amount), 0);
      errors.push(...monthErrors);
    } catch (error) {
      const message = error instanceof ApiError ? error.message
        : (error as { code?: string }).code === "P2002" ? "Another entry for this employee, date and meal was saved while importing; import the file again"
        : null;
      if (!message) throw error;
      errors.push(...monthRows.map((r) => ({ line: r.line, error: message })));
    }
  }

  const summary = { imported, failed: errors.length, amount: roundPaise(amount) };
  await writeAudit({
    companyId: session.companyId, userId: session.sub, action: "CANTEEN_CONSUMPTION_IMPORTED", entity: "CanteenConsumption",
    meta: { fileName: parsed.data.fileName ?? null, ...summary },
  });
  return Response.json({ summary, errors: errors.sort((a, b) => a.line - b.line).slice(0, 500) });
});
