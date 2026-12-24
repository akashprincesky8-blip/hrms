import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { getBillingConfig } from "@/lib/billing-server";
import { isTallyVersion } from "@/lib/tally-xml";
import { payrollJournal, payrollPayments } from "@/lib/tally-payroll";
import { validMonth } from "@/lib/validation";
import { requirePermission } from "@/lib/permissions";
import { assertCompanyWide } from "@/lib/plant-scope";

export const GET = handle(async (req) => {
  // Journals cover the whole company's payroll: payroll.run (default ADMIN
  // and HR), and never for a user limited to some plants.
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  await requirePermission(session, "payroll.run", "COMPANY");
  await assertCompanyWide(session, "The Tally payroll journal");
  const { companyId, sub } = session;
  const params = new URL(req.url).searchParams;
  const month = params.get("month") ?? "";
  const type = params.get("type") ?? "preview";
  if (!validMonth(month) || !["preview", "masters", "journals", "payments"].includes(type))
    return jsonError("Invalid month or export type");
  const run = await db.payrollRun.findFirst({
    where: { companyId, month, status: "LOCKED", approvedAt: { not: null } },
    include: {
      payslips: {
        orderBy: { id: "asc" },
        select: { id: true, employeeId: true, grossEarnings: true, netPay: true, componentsJson: true },
      },
    },
  });
  if (!run) return jsonError("Only independently approved payroll can be exported", 409);
  const billing = await getBillingConfig(companyId);
  if (!isTallyVersion(billing.tallyVersion)) return jsonError("Check Tally version in billing settings");
  const input = {
    month,
    id: run.id,
    company: billing.tallyCompany,
    version: billing.tallyVersion,
    educationMode: billing.tallyEducationMode === true,
    slips: run.payslips.map((p) => {
      const snapshot = p.componentsJson as { inputs?: { employeeCode?: string } };
      return {
        id: p.id,
        code: snapshot?.inputs?.employeeCode ?? p.employeeId,
        net: Number(p.netPay),
        gross: Number(p.grossEarnings),
        components: p.componentsJson,
      };
    }),
  };
  const result=payrollJournal(input);
  let payment;
  if(type==='payments'){
    if(!run.paidAt||!run.bankLedger||!run.paymentDate||!run.paymentReference)return jsonError('Record completed payment with bank ledger and payment date first',409);
    // Salaries on hold when the payment was recorded were not in the bank batch;
    // they are paid separately when the hold is released.
    const held=new Set(((run.totalsJson as {heldPayslipIds?:unknown}|null)?.heldPayslipIds as string[]|undefined)??[]);
    payment=payrollPayments({...input,slips:input.slips.filter((slip)=>!held.has(slip.id)),bank:run.bankLedger,date:run.paymentDate,reference:run.paymentReference});
  }
  const {count,total}=payment??result;
  const {ledgers}=result;
  if (type === "preview")
    return Response.json(
      { count, total, ledgers, company: billing.tallyCompany },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  const xml = payment?.xml ?? (type === "masters" ? result.masters : result.journals);
  if (Buffer.byteLength(xml) > 5 * 1024 * 1024) return jsonError("Payroll XML exceeds the 5 MB file limit", 413);
  await writeAudit({
    companyId,
    userId: sub,
    action: "PAYROLL_XML_DOWNLOADED",
    entity: "PayrollRun",
    entityId: run.id,
    meta: { type, count, total },
  });
  return new Response(xml, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Content-Disposition": `attachment; filename="payroll-${month}-${type}.xml"`,
    },
  });
});
