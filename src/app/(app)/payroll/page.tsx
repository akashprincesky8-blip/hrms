"use client";

import { useCallback, useEffect, useState } from "react";
import { Banknote, Play, FileText, Download, Printer } from "lucide-react";
import { api, register, patch, post, del, downloadCsv } from "@/lib/client";
import { Card, Badge, Spinner, Modal, EmptyState } from "@/components/ui";
import { fmtMoney, currentMonth, fmtInstantDate } from "@/lib/utils";

function previousMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

interface Run {
  processedById: string | null;
  paidAt: string | null;
  bankLedger?:string|null;
  id: string;
  month: string;
  status: string;
  totalsJson: { employees?: number; totalGross?: number; totalNet?: number; totalOtPay?: number } | null;
  processedAt: string | null;
}

interface Payslip {
  id: string;
  workedDays: string;
  paidDays: string;
  lopDays: string;
  grossEarnings: string;
  otPay: string;
  lateDeduction: string;
  totalDeductions: string;
  netPay: string;
  payrollRun?: { month: string; status: string; processedAt: string | null };
  componentsJson: {
    cost?:{monthly:number;annual:number;pf:number;esi:number;fixed:number;employerCost:number};
    lines?: { code: string; name: string; type: string; amount: number }[];
  } | null;
  employee: { firstName: string; lastName: string; employeeCode: string; department?: { name: string } | null };
}

export default function PayrollPage() {
  const [preview,setPreview] = useState<{month:string;count:number;total:number;ledgers:string[];company?:string} | null>(null);
  async function previewJournal() {
    setError(null);
    setRunning(true);
    try {
      const data = await api<{count:number;total:number;ledgers:string[];company?:string}>(`/api/tally/payroll?month=${month}`);
      setPreview({...data,month});
    } catch(e) {setError(e instanceof Error ? e.message : "Preview failed");}
    finally {setRunning(false);}
  }
  const [adminId, setAdminId] = useState<string | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [payslips, setPayslips] = useState<Payslip[]>([]);
  const [isApprover, setIsApprover] = useState(false);
  // Payroll runs only for months that have ended, so open on the latest
  // closed month instead of the month still in progress.
  const thisMonth = currentMonth();
  const [month, setMonth] = useState(() => previousMonth(thisMonth));
  const monthOpen = month >= thisMonth;
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [selected, setSelected] = useState<Payslip | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await register<{ admin: boolean; userId: string; runs: Run[]; payslips: Payslip[]; isApprover: boolean }, "payslips">(`/api/payroll/payslips?month=${month}`, "payslips");
      setAdminId(data.admin ? data.userId : null);
      setRuns(data.runs);
      setPayslips(data.payslips);
      setIsApprover(data.isApprover);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
    setLoading(false);
  }, [month]);

  useEffect(() => {
    load();
  }, [load]);

  async function runPayroll() {
    setRunning(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await post<{ payslips: number; totalNet: number }>("/api/payroll/run", { month });
      setSuccess(`Calculated, awaiting independent approval: ${res.payslips} payslips, net ₹${res.totalNet.toLocaleString("en-IN")}`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Payroll failed");
    }
    setRunning(false);
  }

  async function removeFailedRun(id: string) {
    if (!window.confirm("Delete this failed payroll run so the month can be retried?")) return;
    try { await del(`/api/payroll/run?id=${encodeURIComponent(id)}`); await load(); }
    catch (error) { setError(error instanceof Error ? error.message : "Could not delete run"); }
  }

  // A calculated run that is not approved or paid can be discarded and
  // recalculated; the server reverses payslips, OT, advance and absence rows.
  async function discardRun(run: Run) {
    const reason = window.prompt(`Why discard the ${run.month} calculation? (at least 10 characters, recorded in the audit log)`)?.trim();
    if (reason === undefined) return;
    if (reason.length < 10) { setError("Give a reason of at least 10 characters to discard a calculation"); return; }
    if (!window.confirm(`Discard payroll calculation for ${run.month}? Its payslips and generated absences will be removed so it can be recalculated.`)) return;
    setRunning(true);
    setSuccess(null);
    try {
      await api(`/api/payroll/run?id=${encodeURIComponent(run.id)}`, { method: "DELETE", body: JSON.stringify({ reason }) });
      await load();
      setSuccess(`Calculation for ${run.month} discarded; correct the inputs and run payroll again`);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not discard calculation"); }
    finally { setRunning(false); }
  }

  async function decide(run: Run, action: "approve" | "record-payment") {
    const reference = action === "record-payment" ? window.prompt("Enter the completed payment reference. This does not send money.") : undefined;
    if (reference === null || (action === "approve" && !window.confirm(`Approve payroll for ${run.month}?`))) return;
    const bankLedger=action==='record-payment'?window.prompt('Tally bank ledger name (leave blank to skip payment XML)')?.trim():undefined;
    if(action==='record-payment'&&bankLedger===undefined)return;
    const paymentDate=bankLedger?window.prompt('Completed bank payment date (YYYY-MM-DD)'):undefined;
    if(bankLedger&&!paymentDate)return;
    setRunning(true);
    setSuccess(null);
    try {
      await patch("/api/payroll/run", {id:run.id, action, reference,bankLedger:bankLedger||undefined,paymentDate});
      await load();
      setSuccess(action === "approve" ? "Payroll approved" : "Payment recorded");
    } catch (e) { setError(e instanceof Error ? e.message : "Decision failed"); }
    finally { setRunning(false); }
  }

  function exportCsv() {
    downloadCsv(`payslips-${month}.csv`, payslips.map((p) => ({
      Month: month,
      Code: p.employee.employeeCode,
      Employee: `${p.employee.firstName} ${p.employee.lastName}`,
      Department: p.employee.department?.name ?? "",
      "Paid days": p.paidDays,
      "LOP days": p.lopDays,
      Gross: p.grossEarnings,
      "OT pay": p.otPay,
      "Late deduction": p.lateDeduction,
      Deductions: p.totalDeductions,
      "Net pay": p.netPay,
    })));
  }

  function printPayslip() {
    window.print();
  }

  if (loading) return <Spinner />;

  const monthRun = runs.find((r) => r.month === month);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Payroll</h1>
          <p className="text-sm text-slate-500">Salary + overtime pay + late/LOP deductions, India statutory or global</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="input w-44" />
          <button className="btn-secondary" onClick={exportCsv} disabled={payslips.length === 0}><Download size={15} /> Export CSV</button>
          {isApprover && (
            <button className="btn-primary" onClick={runPayroll} disabled={running || !!monthRun || monthOpen} title={monthOpen ? "Payroll can be run after the month ends" : undefined}>
              <Play size={15} /> {monthRun ? "Already run" : monthOpen ? "Month in progress" : running ? "Running..." : "Run payroll"}
            </button>
          )}
        </div>
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
      {success && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{success}</p>}

      {monthRun?.status === "LOCKED" && <Card title="Tally · salary journals">
        <button className="btn-secondary" disabled={running} onClick={previewJournal}>Validate and preview XML</button>
        {preview?.month === month && <div className="mt-3 space-y-2 text-sm">
          <p>{preview.company || "Current Tally company"} · {preview.count} journals · debit and credit {fmtMoney(preview.total)} each</p>
          <details><summary className="cursor-pointer">{preview.ledgers.length} ledgers</summary><p className="break-words">{preview.ledgers.join(" · ")}</p></details>
          <p>Import masters before journals. Repeated downloads have the same voucher IDs. Check existing imports before retrying.</p>
          <div className="flex flex-wrap gap-2">{["masters","journals",...(monthRun.paidAt&&monthRun.bankLedger?["payments"]:[])].map(type=><a key={type} className="btn-secondary" href={`/api/tally/payroll?month=${month}&type=${type}`} download>Download {type}</a>)}</div>
        </div>}
      </Card>}
      {/* Runs */}
      {isApprover && runs.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {(monthRun ? [monthRun, ...runs.filter(r => r !== monthRun)] : runs).slice(0, 4).map((r) => (
            <Card key={r.id}>
              <div className="flex items-center justify-between">
                <span className="rounded-lg bg-brand-50 p-2 text-brand-600"><Banknote size={18} /></span>
                <Badge tone={r.status === "COMPLETED" ? "green" : "amber"}>{r.paidAt ? "Paid" : r.status === "LOCKED" ? "Approved" : r.status === "COMPLETED" ? "Awaiting approval" : r.status}</Badge>
              </div>
              <p className="mt-2 font-semibold">{r.month}</p>
              <p className="text-xs text-slate-500">
                {r.totalsJson?.employees ?? 0} employees · net {fmtMoney(r.totalsJson?.totalNet ?? 0)}
                {r.totalsJson?.totalOtPay ? ` · OT ${fmtMoney(r.totalsJson.totalOtPay)}` : ""}
              </p>
              {adminId && r.month === month && r.status === "COMPLETED" && r.processedById !== adminId && <button className="btn-primary mt-2" disabled={running} onClick={() => decide(r,"approve")}>Approve payroll</button>}
              {adminId && r.month === month && r.status === "LOCKED" && !r.paidAt && <button className="btn-secondary mt-2" disabled={running} onClick={() => decide(r,"record-payment")}>Record payment</button>}
              {r.month === month && r.status === "COMPLETED" && !r.paidAt && <button className="mt-2 block text-xs font-medium text-red-600" disabled={running} onClick={() => discardRun(r)}>Discard calculation</button>}
              {r.status === "FAILED" && <button className="mt-2 text-xs font-medium text-red-600" onClick={() => removeFailedRun(r.id)}>Delete and retry</button>}
            </Card>
          ))}
        </div>
      )}

      {/* Payslips */}
      <Card title={`Payslips — ${month}`} subtitle={isApprover ? "All employees" : "Your payslips"}>
        {payslips.length === 0 ? (
          <EmptyState title="No payslips for this month" hint={isApprover ? "Run payroll to generate" : "Payslips appear after HR runs payroll"} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px]">
              <thead className="border-b border-slate-100">
                <tr>
                  <th className="th">Employee</th>
                  <th className="th">Paid days</th>
                  <th className="th">Gross</th>
                  <th className="th">OT pay</th>
                  <th className="th">Late deduction</th>
                  <th className="th">Deductions</th>
                  <th className="th">Net pay</th>
                  <th className="th"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {payslips.map((p) => (
                  <tr key={p.id} className="hover:bg-slate-50/60">
                    <td className="td font-medium">
                      {p.employee.firstName} {p.employee.lastName}
                      <span className="block text-[11px] font-normal text-slate-400">{p.employee.employeeCode} · {p.employee.department?.name ?? "—"}</span>
                    </td>
                    <td className="td">{p.paidDays}{Number(p.lopDays) > 0 && <span className="text-xs text-red-500"> (-{p.lopDays} LOP)</span>}</td>
                    <td className="td">{fmtMoney(p.grossEarnings)}</td>
                    <td className="td">{Number(p.otPay) > 0 ? <span className="font-medium text-emerald-700">{fmtMoney(p.otPay)}</span> : "—"}</td>
                    <td className="td">{Number(p.lateDeduction) > 0 ? <span className="text-red-600">{fmtMoney(p.lateDeduction)}</span> : "—"}</td>
                    <td className="td">{fmtMoney(p.totalDeductions)}</td>
                    <td className="td font-bold">{fmtMoney(p.netPay)}</td>
                    <td className="td">
                      <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => setSelected(p)}><FileText size={14} /> View</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Payslip modal */}
      <Modal open={!!selected} onClose={() => setSelected(null)} title={`Payslip — ${selected?.employee.firstName} ${selected?.employee.lastName}`} wide>
        {selected && (
          <div className="space-y-4 text-sm">
            <div className="print-area space-y-4">
              <div className="grid grid-cols-3 gap-3 text-center">
                <div className="rounded-lg bg-slate-50 p-3"><p className="text-xs text-slate-500">Paid days</p><p className="font-bold">{selected.paidDays}</p></div>
                <div className="rounded-lg bg-slate-50 p-3"><p className="text-xs text-slate-500">LOP days</p><p className="font-bold">{selected.lopDays}</p></div>
                <div className="rounded-lg bg-emerald-50 p-3"><p className="text-xs text-emerald-600">Net pay</p><p className="font-bold text-emerald-700">{fmtMoney(selected.netPay)}</p></div>
              </div>
              {selected.componentsJson?.cost && <div className="rounded-lg bg-slate-50 p-3 text-xs leading-6"><b>Employer contributions · not deducted from net pay</b><p>PF {fmtMoney(selected.componentsJson.cost.pf)} · ESI {fmtMoney(selected.componentsJson.cost.esi)} · Benefits and provisions {fmtMoney(selected.componentsJson.cost.fixed)}</p><p>Employer cost {fmtMoney(selected.componentsJson.cost.employerCost)} · Monthly CTC {fmtMoney(selected.componentsJson.cost.monthly)} · Annualized CTC {fmtMoney(selected.componentsJson.cost.annual)}</p></div>}
              <p className="hidden print:block"><b>Nypun HRMS</b> · Payslip for {month} · {selected.employee.firstName} {selected.employee.lastName} ({selected.employee.employeeCode})</p>
              <table className="w-full">
                <thead><tr className="border-b"><th className="th">Component</th><th className="th text-right">Amount</th></tr></thead>
                <tbody className="divide-y divide-slate-50">
                  {selected.componentsJson?.lines?.map((l, i) => (
                    <tr key={i}>
                      <td className={`td ${l.type === "DEDUCTION" ? "text-red-600" : ""}`}>{l.name}</td>
                      <td className={`td text-right font-medium ${l.type === "DEDUCTION" ? "text-red-600" : ""}`}>{l.type === "DEDUCTION" ? "-" : ""}{fmtMoney(l.amount)}</td>
                    </tr>
                  ))}
                  <tr className="border-t-2 border-slate-200">
                    <td className="td font-bold">Net pay</td>
                    <td className="td text-right font-bold">{fmtMoney(selected.netPay)}</td>
                  </tr>
                </tbody>
              </table>
              <p className="text-[11px] text-slate-500">Generated {fmtInstantDate(selected.payrollRun?.processedAt ?? new Date())} · statutory deductions as per company payroll rules</p>
            </div>
            <div className="flex justify-end print:hidden">
              <button className="btn-secondary" onClick={printPayslip}><Printer size={14} /> Print / Save PDF</button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
