import type { ApprovalRequest, Prisma } from "@prisma/client";
import { ApiError } from "../errors";
import { registerApprovalHandler } from "../approval-handlers";
import { writeAudit } from "../audit";
import { notifyEmployee, personName } from "../notify";
import {
  allowedDeductions, annualTax, countedItems, fyPayslips, fyQuarter, fyRange, missingRuleMessage, payslipTaxableGross, payslipTds,
  readPreviousEmployer, taxRulesFor, taxableIncomeOf, type TaxRegimeName,
} from "../income-tax";

/**
 * Form 16 for one employee and financial year.
 *
 *  - Part A is the certificate downloaded from TRACES. It is never produced
 *    here: HR uploads the TRACES PDF through the documents store and attaches
 *    it with its certificate number.
 *  - Part B (annexure) is prepared by the employer from payroll records:
 *    `buildPartB` snapshots it as JSON, clearly labelled as such.
 *  - Release needs Part A attached and Part B generated, then a
 *    FORM16_RELEASE approval: approval -> RELEASED and the employee is told;
 *    rejection or cancellation leaves it DRAFT. HR can withdraw a released
 *    Form 16 (with a reason) -> WITHDRAWN; generating Part B or attaching a
 *    new Part A brings it back to DRAFT.
 *
 * Import this file from the approval decision API so final decisions apply:
 *   import "@/lib/handlers/form16";
 */

type Tx = Prisma.TransactionClient;

export const FORM16_MODULE = "FORM16_RELEASE";
export const FORM16_ENTITY = "Form16";
export const FORM16_LINK = "/tax/form16";
export const PART_B_LABEL = "Part B (Annexure): prepared by the employer from its payroll records. It is not issued by TRACES; Part A is the TRACES certificate attached separately.";

const SALARY_EXEMPTIONS = ["HRA", "LTA"] as const;
const HOUSE_PROPERTY = ["24B"] as const;
const round = (n: number) => Math.round(n * 100) / 100;
const iso = (d: Date) => d.toISOString().slice(0, 10);

export interface PartB {
  label: string;
  fy: string;
  assessmentYear: string;
  preparedAt: string;
  employer: { name: string; address: string | null; tan: string | null; pan: string | null; note: string };
  employee: { id: string; employeeCode: string; name: string; pan: string | null; designation: string | null; periodFrom: string; periodTo: string };
  regime: TaxRegimeName;
  declarationStatus: string | null;
  salary: { section17_1: number; section17_2: number; section17_3: number; fromPreviousEmployer: number; total: number };
  exemptionsSection10: { bySection: Record<string, number>; total: number };
  deductionsSection16: { standardDeduction: number; total: number };
  incomeChargeableSalaries: number;
  houseProperty: { section24B: number };
  grossTotalIncome: number;
  chapterVIA: { bySection: Record<string, number>; total: number };
  taxableIncome: number;
  tax: { onTotalIncome: number; rebate87A: number; surcharge: number; cess: number; total: number; relief89: number; netPayable: number };
  tdsDeducted: { quarters: { quarter: string; months: string[]; amount: number }[]; total: number; previousEmployer: number };
  balance: number;
  rulesSource: string;
  notes: string[];
}

/** Part B snapshot from payslips of completed/approved runs and the verified declaration. Throws 409 when the regime has no rule. */
export async function buildPartB(tx: Tx, companyId: string, employeeId: string, fy: string): Promise<PartB> {
  const { startDate, endDate } = fyRange(fy);
  const employee = await tx.employee.findFirst({
    where: { id: employeeId, companyId },
    select: {
      id: true, employeeCode: true, firstName: true, lastName: true, panNumber: true, dateOfJoining: true, dateOfLeaving: true,
      designation: { select: { title: true } },
      company: { select: { name: true, legalName: true, settings: { select: { billingJson: true } } } },
      taxDeclarations: { where: { fy }, select: { regime: true, status: true, itemsJson: true, previousEmployerJson: true } },
    },
  });
  if (!employee) throw new ApiError(404, "Employee not found");
  const slips = await fyPayslips(tx, companyId, employeeId, fy);
  if (!slips.length) throw new ApiError(409, `No completed or approved payroll for ${employee.employeeCode} in FY ${fy}; there is nothing to certify`);

  const declaration = employee.taxDeclarations[0] ?? null;
  const counts = !!declaration && (declaration.status === "SUBMITTED" || declaration.status === "VERIFIED");
  const regime: TaxRegimeName = counts ? declaration.regime : "NEW";
  const rules = await taxRulesFor(tx, companyId, fy, regime);
  if (!rules) throw new ApiError(409, missingRuleMessage(fy, regime));
  // Only verified amounts reach a certificate.
  const verified = declaration?.status === "VERIFIED" ? countedItems(declaration) : [];
  const allowed = allowedDeductions(rules, verified);
  const previous = counts ? readPreviousEmployer(declaration.previousEmployerJson) : null;

  const salary17_1 = round(slips.reduce((s, p) => s + payslipTaxableGross(p), 0));
  const fromPrevious = round(previous?.income ?? 0);
  const totalSalary = round(salary17_1 + fromPrevious);
  const pick = (sections: readonly string[]) => Object.fromEntries(Object.entries(allowed.bySection).filter(([k, v]) => sections.includes(k) && v > 0));
  const exemptions = pick(SALARY_EXEMPTIONS);
  const exemptTotal = Object.values(exemptions).reduce((s, v) => s + v, 0);
  const standardDeduction = Math.min(rules.standardDeduction, Math.max(0, totalSalary - exemptTotal));
  const chargeable = round(Math.max(0, totalSalary - exemptTotal - standardDeduction));
  const section24B = allowed.bySection["24B"] ?? 0;
  const viaSections = Object.fromEntries(Object.entries(allowed.bySection).filter(([k, v]) => !(SALARY_EXEMPTIONS as readonly string[]).includes(k) && !(HOUSE_PROPERTY as readonly string[]).includes(k) && v > 0));
  const viaTotal = Object.values(viaSections).reduce((s, v) => s + v, 0);
  const grossTotal = round(chargeable - section24B);
  const taxable = Math.max(0, taxableIncomeOf({ rules, projectedAnnualGross: salary17_1, previousEmployerIncome: fromPrevious, deductions: allowed.total }));
  const tax = annualTax(rules, taxable);

  const quarters = [1, 2, 3, 4].map((q) => {
    const inQuarter = slips.filter((s) => fyQuarter(s.payrollRun.month) === q);
    return { quarter: `Q${q}`, months: inQuarter.map((s) => s.payrollRun.month), amount: round(inQuarter.reduce((s, p) => s + payslipTds(p), 0)) };
  });
  const tdsTotal = round(quarters.reduce((s, q) => s + q.amount, 0));
  const previousTds = round(previous?.tds ?? 0);
  const billing = employee.company.settings?.billingJson as { companyAddress?: unknown } | null | undefined;
  const start = Number(fy.slice(0, 4));
  const notes = [
    "Salary u/s 17(1) is gross earnings less loss of pay from payslips of completed or approved payroll runs; perquisites (17(2)) and profits in lieu of salary (17(3)) are not recorded by this system.",
    declaration?.status === "VERIFIED" ? "Deductions and exemptions are the amounts HR verified on the employee's declaration, limited by the tax rule." : "No verified declaration: no deductions or exemptions are included.",
    "Professional tax u/s 16(iii) and relief u/s 89 are not computed; check them before issuing.",
    `Tax rules: ${rules.source}.`,
  ];
  return {
    label: PART_B_LABEL,
    fy, assessmentYear: `${start + 1}-${String((start + 2) % 100).padStart(2, "0")}`,
    preparedAt: new Date().toISOString(),
    employer: {
      name: employee.company.legalName || employee.company.name,
      address: typeof billing?.companyAddress === "string" ? billing.companyAddress : null,
      tan: null, pan: null,
      note: "Employer TAN and PAN are as printed on Part A (TRACES).",
    },
    employee: {
      id: employee.id, employeeCode: employee.employeeCode, name: personName(employee), pan: employee.panNumber?.toUpperCase() ?? null,
      designation: employee.designation?.title ?? null,
      periodFrom: iso(employee.dateOfJoining > startDate ? employee.dateOfJoining : startDate),
      periodTo: iso(employee.dateOfLeaving && employee.dateOfLeaving < endDate ? employee.dateOfLeaving : endDate),
    },
    regime, declarationStatus: declaration?.status ?? null,
    salary: { section17_1: salary17_1, section17_2: 0, section17_3: 0, fromPreviousEmployer: fromPrevious, total: totalSalary },
    exemptionsSection10: { bySection: exemptions, total: exemptTotal },
    deductionsSection16: { standardDeduction, total: standardDeduction },
    incomeChargeableSalaries: chargeable,
    houseProperty: { section24B: -section24B },
    grossTotalIncome: grossTotal,
    chapterVIA: { bySection: viaSections, total: viaTotal },
    taxableIncome: taxable,
    tax: { onTotalIncome: tax.tax, rebate87A: tax.rebate, surcharge: tax.surcharge, cess: tax.cess, total: tax.total, relief89: 0, netPayable: tax.total },
    tdsDeducted: { quarters, total: tdsTotal, previousEmployer: previousTds },
    balance: round(tax.total - tdsTotal - previousTds),
    rulesSource: rules.source,
    notes,
  };
}

/** Whether a Form 16 has everything a release needs. */
export function releaseBlockers(form: { partADocumentId: string | null; certificateNo: string | null; partBJson: unknown }): string[] {
  const missing: string[] = [];
  if (!form.partADocumentId) missing.push("upload the TRACES Part A");
  if (!form.certificateNo) missing.push("enter the TRACES certificate number");
  if (!form.partBJson) missing.push("generate Part B");
  return missing;
}

async function lockForm(tx: Tx, request: ApprovalRequest) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Form16" WHERE id = ${request.entityId} AND "companyId" = ${request.companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Form 16 not found");
  return tx.form16.findUniqueOrThrow({ where: { id: request.entityId } });
}

async function lastApprover(tx: Tx, request: ApprovalRequest) {
  const action = await tx.approvalAction.findFirst({ where: { requestId: request.id, decision: { in: ["APPROVE", "APPROVED"] } }, orderBy: { createdAt: "desc" }, select: { actorUserId: true } });
  return action?.actorUserId ?? request.requesterUserId ?? null;
}

registerApprovalHandler(FORM16_MODULE, {
  async onApproved(tx, request) {
    const form = await lockForm(tx, request);
    if (form.approvalRequestId !== request.id) throw new ApiError(409, "This Form 16 was changed after the release was requested; request release again");
    if (form.status !== "DRAFT") throw new ApiError(409, `This Form 16 is ${form.status.toLowerCase()}`);
    const missing = releaseBlockers(form);
    if (missing.length) throw new ApiError(409, `Cannot release Form 16: ${missing.join(", ")}`);
    const by = await lastApprover(tx, request);
    const now = new Date();
    await tx.form16.update({ where: { id: form.id }, data: { status: "RELEASED", releasedById: by, releasedAt: now } });
    await writeAudit({ companyId: form.companyId, userId: by ?? undefined, action: "FORM16_RELEASED", entity: FORM16_ENTITY, entityId: form.id, meta: { fy: form.fy, employeeId: form.employeeId, approvalRequestId: request.id, certificateNo: form.certificateNo } }, tx);
    await notifyEmployee(tx, form.companyId, form.employeeId, { title: `Your Form 16 for FY ${form.fy} is available`, link: FORM16_LINK, type: "PAYROLL" });
  },
  async onRejected(tx, request) {
    const form = await lockForm(tx, request);
    if (form.approvalRequestId !== request.id) return;
    await tx.form16.update({ where: { id: form.id }, data: { approvalRequestId: null } });
    await writeAudit({ companyId: form.companyId, action: "FORM16_RELEASE_REJECTED", entity: FORM16_ENTITY, entityId: form.id, meta: { fy: form.fy, employeeId: form.employeeId, approvalRequestId: request.id } }, tx);
  },
  async onCancelled(tx, request) {
    const form = await lockForm(tx, request);
    if (form.approvalRequestId !== request.id) return;
    await tx.form16.update({ where: { id: form.id }, data: { approvalRequestId: null } });
    await writeAudit({ companyId: form.companyId, action: "FORM16_RELEASE_CANCELLED", entity: FORM16_ENTITY, entityId: form.id, meta: { fy: form.fy, employeeId: form.employeeId, approvalRequestId: request.id } }, tx);
  },
  describe: (request) => `${request.title}. Approving makes the Form 16 (TRACES Part A and the employer's Part B) visible to the employee.`,
});
