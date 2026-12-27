import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { personName } from "@/lib/notify";
import { requirePermission } from "@/lib/permissions";
import { allOf, scopedEmployeeWhere } from "@/lib/plant-scope";
import { TAX_RUN_STATUSES, fyMonths, fyRange } from "@/lib/income-tax";
import { openingInputSchema } from "@/lib/tax-opening";
import { iso, resolveFy } from "../_shared";

/**
 * Opening YTD for TDS (src/lib/tax-opening.ts): salary and tax this company
 * paid an employee in the financial year before its payroll ran here.
 * tax.verify (default ADMIN, HR), employees within the caller's scope only;
 * amounts never leave this route or the TDS register.
 *
 *   GET ?fy=            the year's opening balances
 *   POST { employeeCode, fy, throughMonth, taxableSalary, tds, employeePf?, professionalTax?, note? }
 *                       create or replace one (audited with the old figures)
 *   DELETE ?id=         remove one (audited)
 *
 * The months covered (financial year start to `throughMonth`) must have ended
 * and must not have payroll calculated here, or pay would count twice.
 */

const num = (v: { toString(): string }) => Number(v.toString());
const view = (row: { id: string; fy: string; throughMonth: string; taxableSalary: { toString(): string }; tds: { toString(): string }; employeePf: { toString(): string }; professionalTax: { toString(): string }; note: string | null; updatedAt: Date; employee: { id: string; employeeCode: string; firstName: string; lastName: string } }) => ({
  id: row.id, fy: row.fy, throughMonth: row.throughMonth,
  taxableSalary: num(row.taxableSalary), tds: num(row.tds), employeePf: num(row.employeePf), professionalTax: num(row.professionalTax),
  note: row.note, updatedAt: row.updatedAt,
  employee: { id: row.employee.id, employeeCode: row.employee.employeeCode, name: personName(row.employee) },
});
const employeeSelect = { select: { id: true, employeeCode: true, firstName: true, lastName: true } } as const;

export const GET = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "tax.verify", "PLANT");
  const { fy } = await resolveFy(db, session.companyId, new URL(req.url).searchParams.get("fy"));
  const rows = await db.taxOpeningBalance.findMany({
    where: { companyId: session.companyId, fy, employee: allOf({ companyId: session.companyId }, await scopedEmployeeWhere(session, scope)) },
    include: { employee: employeeSelect },
    orderBy: { employee: { employeeCode: "asc" } },
    take: 5000,
  });
  return Response.json({ fy, balances: rows.map(view) }, { headers: { "Cache-Control": "private, no-store" } });
});

export const POST = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "tax.verify", "PLANT");
  const parsed = openingInputSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the opening YTD figures"));
  const d = parsed.data;
  const { today } = await resolveFy(db, session.companyId, d.fy);
  const { startMonth } = fyRange(d.fy);
  if (!fyMonths(d.fy).includes(d.throughMonth)) return jsonError(`"Up to month" must be a month of FY ${d.fy} (${startMonth} onwards)`);
  if (d.throughMonth >= iso(today).slice(0, 7)) return jsonError("The opening YTD can only cover months that have ended");
  const employee = await db.employee.findFirst({
    where: allOf({ companyId: session.companyId, employeeCode: d.employeeCode }, await scopedEmployeeWhere(session, scope)),
    select: { id: true, employeeCode: true, dateOfJoining: true },
  });
  if (!employee) return jsonError("No employee with this code in your scope", 404);
  if (iso(employee.dateOfJoining).slice(0, 7) > d.throughMonth) return jsonError(`${employee.employeeCode} joined after ${d.throughMonth}; there is nothing to carry in`);
  const overlap = await db.payslip.findFirst({
    where: { employeeId: employee.id, payrollRun: { companyId: session.companyId, status: { in: [...TAX_RUN_STATUSES] }, month: { gte: startMonth, lte: d.throughMonth } } },
    select: { payrollRun: { select: { month: true } } },
    orderBy: { payrollRun: { month: "asc" } },
  });
  if (overlap) return jsonError(`Payroll calculated here already covers ${overlap.payrollRun.month} for ${employee.employeeCode}; the opening YTD must end before the first month calculated in this system`, 409);

  const data = {
    throughMonth: d.throughMonth, taxableSalary: d.taxableSalary, tds: d.tds, employeePf: d.employeePf ?? 0, professionalTax: d.professionalTax ?? 0,
    note: d.note?.trim() || null, updatedById: session.sub,
  };
  const saved = await db.$transaction(async (tx) => {
    const before = await tx.taxOpeningBalance.findUnique({ where: { employeeId_fy: { employeeId: employee.id, fy: d.fy } } });
    const row = await tx.taxOpeningBalance.upsert({
      where: { employeeId_fy: { employeeId: employee.id, fy: d.fy } },
      create: { ...data, companyId: session.companyId, employeeId: employee.id, fy: d.fy },
      update: data,
      include: { employee: employeeSelect },
    });
    const figures = (r: { throughMonth: string; taxableSalary: { toString(): string }; tds: { toString(): string }; employeePf: { toString(): string }; professionalTax: { toString(): string } }) =>
      ({ throughMonth: r.throughMonth, taxableSalary: num(r.taxableSalary), tds: num(r.tds), employeePf: num(r.employeePf), professionalTax: num(r.professionalTax) });
    await writeAudit({
      companyId: session.companyId, userId: session.sub, action: before ? "TAX_OPENING_UPDATED" : "TAX_OPENING_CREATED", entity: "TaxOpeningBalance", entityId: row.id,
      meta: { employeeId: employee.id, fy: d.fy, before: before ? figures(before) : null, after: figures(row), note: data.note },
    }, tx);
    return row;
  });
  return Response.json({ balance: view(saved) });
});

export const DELETE = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "tax.verify", "PLANT");
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return jsonError("Choose the opening YTD to remove");
  const row = await db.taxOpeningBalance.findFirst({
    where: { id, companyId: session.companyId, employee: allOf({ companyId: session.companyId }, await scopedEmployeeWhere(session, scope)) },
  });
  if (!row) return jsonError("Opening YTD not found", 404);
  await db.$transaction(async (tx) => {
    await tx.taxOpeningBalance.delete({ where: { id: row.id } });
    await writeAudit({
      companyId: session.companyId, userId: session.sub, action: "TAX_OPENING_DELETED", entity: "TaxOpeningBalance", entityId: row.id,
      meta: { employeeId: row.employeeId, fy: row.fy, throughMonth: row.throughMonth, taxableSalary: num(row.taxableSalary), tds: num(row.tds) },
    }, tx);
  });
  return Response.json({ ok: true });
});
