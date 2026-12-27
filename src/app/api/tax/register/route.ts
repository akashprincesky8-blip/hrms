import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { personName } from "@/lib/notify";
import { requirePermission } from "@/lib/permissions";
import { allOf, scopedEmployeeWhere } from "@/lib/plant-scope";
import { CSV_BOM, toCsv } from "@/lib/client";
import {
  TAX_RUN_STATUSES, declarationBasis, fyMonths, fyRange, lastCountedRegimes, payslipTaxableGross, payslipTds,
} from "@/lib/income-tax";
import { bothRegimes, maskPan, projectRegime, projectedGrossBatch, resolveFy } from "../_shared";

/**
 * TDS register for a financial year (tax.verify): per employee and month the
 * gross, taxable gross (gross less loss of pay, late and gate-pass deductions
 * and fine refunds) and TDS deducted, from payslips of completed or approved
 * payroll runs; the paid full and final settlement of the year (taxable
 * amount and TDS); the regime (declarationBasis); the projected annual tax
 * (paid salary plus the contracted monthly gross for unpaid months, with the
 * counted declaration, PF and professional tax) and the balance still to
 * deduct. A fixed number of queries whatever the number of employees.
 * ?format=csv downloads it (UTF-8 with BOM, like other exports).
 */

const MONTH_LABEL = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const label = (month: string) => `${MONTH_LABEL[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`;

export const GET = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "tax.verify", "PLANT");
  const url = new URL(req.url);
  const { fy, today, current } = await resolveFy(db, session.companyId, url.searchParams.get("fy"));
  const locationId = url.searchParams.get("locationId");
  const { startMonth, endMonth } = fyRange(fy);
  const months = fyMonths(fy);

  const employees = await db.employee.findMany({
    where: allOf(
      { companyId: session.companyId },
      await scopedEmployeeWhere(session, scope),
      locationId ? { locationId } : {},
      {
        OR: [
          { payslips: { some: { payrollRun: { companyId: session.companyId, status: { in: [...TAX_RUN_STATUSES] }, month: { gte: startMonth, lte: endMonth } } } } },
          { settlements: { some: { status: "CLOSED", lastDay: { gte: fyRange(fy).startDate, lte: fyRange(fy).endDate } } } },
          // Opening YTD entered before the first payroll run here.
          { taxOpeningBalances: { some: { fy } } },
        ],
      },
    ),
    select: {
      id: true, employeeCode: true, firstName: true, lastName: true, panNumber: true, baseSalary: true, dateOfJoining: true, dateOfLeaving: true,
      location: { select: { name: true } },
      taxDeclarations: { where: { fy }, select: { id: true, regime: true, status: true, itemsJson: true, previousEmployerJson: true } },
    },
    orderBy: { employeeCode: "asc" },
    take: 5000,
  });
  const [rules, projections, lastCounted] = await Promise.all([
    bothRegimes(db, session.companyId, fy),
    projectedGrossBatch(db, session.companyId, employees, fy, today),
    lastCountedRegimes(db, session.companyId, employees.flatMap((e) => e.taxDeclarations)),
  ]);

  const rows = [];
  for (const e of employees) {
    const declaration = e.taxDeclarations[0] ?? null;
    const basis = declarationBasis(declaration, declaration ? lastCounted.get(declaration.id) ?? null : null);
    const regime = basis.regime;
    const previous = basis.previous;
    const gross = projections.get(e.id)!;
    const byMonth = new Map(gross.slips.map((s) => [s.payrollRun.month, s]));
    const monthly = months.map((month) => {
      const slip = byMonth.get(month);
      return slip
        ? { month, gross: Number(slip.grossEarnings), taxable: payslipTaxableGross(slip), tds: payslipTds(slip), status: slip.payrollRun.status }
        : { month, gross: null, taxable: null, tds: null, status: null };
    });
    const projection = projectRegime(rules[regime], regime, fy, {
      projectedAnnualGross: gross.projectedAnnualGross, items: basis.items, previousEmployerIncome: previous?.income ?? 0,
      previousEmployerTds: previous?.tds ?? 0, tdsSoFar: gross.ytdTds, employeePf: gross.projectedPf, professionalTax: gross.projectedPt,
    });
    rows.push({
      employee: { id: e.id, employeeCode: e.employeeCode, name: personName(e), pan: maskPan(e.panNumber), location: e.location?.name ?? null },
      regime, declarationStatus: declaration?.status ?? null,
      months: monthly,
      // Paid full and final settlement of the year (taxable after the exemptions HR entered, TDS deducted).
      settlement: gross.settlement.gross ? gross.settlement : null,
      // Opening YTD (paid before payroll ran here), already inside the taxable and TDS totals.
      opening: gross.opening,
      totals: {
        gross: Math.round((monthly.reduce((s, m) => s + (m.gross ?? 0), 0) + gross.settlement.gross + (gross.opening?.salary ?? 0)) * 100) / 100,
        taxable: Math.round(gross.ytdGross * 100) / 100,
        tds: Math.round(gross.ytdTds * 100) / 100,
      },
      previousEmployer: previous,
      projectedAnnualGross: gross.projectedAnnualGross,
      projectedTax: projection.available ? projection.tax!.total : null,
      balance: projection.available ? projection.balance! : null,
      source: projection.available ? projection.source! : projection.message!,
    });
  }

  const sources = {
    OLD: rules.OLD?.source ?? null,
    NEW: rules.NEW?.source ?? null,
  };

  if (url.searchParams.get("format") === "csv") {
    if (!rows.length) return jsonError("No payslips in this financial year to export", 404);
    const csv = toCsv(rows.map((r) => ({
      "Employee code": r.employee.employeeCode, Name: r.employee.name, PAN: r.employee.pan ?? "", Plant: r.employee.location ?? "",
      Regime: r.regime, Declaration: r.declarationStatus ?? "None",
      ...Object.fromEntries(r.months.flatMap((m) => [[`${label(m.month)} taxable`, m.taxable ?? ""], [`${label(m.month)} TDS`, m.tds ?? ""]])),
      "Settlement taxable": r.settlement?.taxable ?? "", "Settlement TDS": r.settlement?.tds ?? "",
      "Opening YTD up to": r.opening?.throughMonth ?? "", "Opening YTD taxable": r.opening?.salary ?? "", "Opening YTD TDS": r.opening?.tds ?? "",
      "Gross (FY)": r.totals.gross, "Taxable gross (FY)": r.totals.taxable, "TDS deducted (FY)": r.totals.tds,
      "Previous employer income": r.previousEmployer?.income ?? 0, "Previous employer TDS": r.previousEmployer?.tds ?? 0,
      "Projected annual gross (estimate)": r.projectedAnnualGross, "Projected annual tax (estimate)": r.projectedTax ?? "Not computed",
      "Balance to deduct (estimate)": r.balance ?? "", "Tax rules": r.source,
    })));
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "TDS_REGISTER_EXPORTED", entity: "TdsRegister", entityId: fy, meta: { fy, rows: rows.length } });
    return new Response(CSV_BOM + csv, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="tds-register-${fy}.csv"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  return Response.json({ fy, current, months, rows, sources, note: "Projected tax and balance are estimates: unpaid months use each employee's current monthly gross salary. Totals include the paid full and final settlement and any opening YTD (salary and TDS paid before payroll ran here)." }, { headers: { "Cache-Control": "private, no-store" } });
});
