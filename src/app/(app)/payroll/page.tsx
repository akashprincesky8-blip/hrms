"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Banknote, Play, FileText, Download, Printer } from "lucide-react";
import { api, register, patch, post, del, downloadCsv } from "@/lib/client";
import { Card, Badge, Spinner, Modal, EmptyState, Field } from "@/components/ui";
import { fmtMoney, currentMonth, fmtInstantDate, todayISO } from "@/lib/utils";
import { parsePayslip, summarizeRun, type PayslipView } from "@/lib/payslip-view";
import { EmployerContributions, RunSummaryCard, StatutoryDetails, WarningBadge, WarningList } from "./payslip-parts";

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
  totalsJson: { employees?: number; totalGross?: number; totalNet?: number; totalOtPay?: number; warnings?: unknown[]; warningCount?: number; calculationVersion?: number } | null;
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
  /** Stored engine output, any calculation version; read only through payslip-view. */
  componentsJson: unknown;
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
  const [userId, setUserId] = useState<string | null>(null);
  const [canApprove, setCanApprove] = useState(false);
  const [canPay, setCanPay] = useState(false);
  // Record-payment dialog: reference, optional Tally bank ledger and payment date.
  const [paying, setPaying] = useState<Run | null>(null);
  const [payment, setPayment] = useState({ reference: "", bankLedger: "", paymentDate: "" });
  const [paymentError, setPaymentError] = useState<string | null>(null);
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
  // "" = all payslips, "ANY" = any warning, else a warning kind code.
  const [warningFilter, setWarningFilter] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await register<{ admin: boolean; canApprove?: boolean; canPay?: boolean; userId: string; runs: Run[]; payslips: Payslip[]; isApprover: boolean }, "payslips">(`/api/payroll/payslips?month=${month}&pageSize=200`, "payslips");
      setUserId(data.userId);
      setCanApprove(data.canApprove ?? data.admin);
      setCanPay(data.canPay ?? data.admin);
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
    } catch (e) {
      setError(e instanceof Error ? e.message : "Payroll failed");
    }
    // A failed run is stored too: reload so its "Delete and retry" shows.
    await load();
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

  async function approve(run: Run) {
    if (!window.confirm(`Approve payroll for ${run.month}?`)) return;
    setRunning(true);
    setSuccess(null);
    try {
      await patch("/api/payroll/run", { id: run.id, action: "approve" });
      await load();
      setSuccess("Payroll approved");
    } catch (e) { setError(e instanceof Error ? e.message : "Decision failed"); }
    finally { setRunning(false); }
  }

  function openPayment(run: Run) {
    setPayment({ reference: "", bankLedger: "", paymentDate: "" });
    setPaymentError(null);
    setPaying(run);
  }

  /** Same rules as the server: reference 3-100 characters; ledger and date together, the date not in the future. */
  function paymentProblem(): string | null {
    const reference = payment.reference.trim(), ledger = payment.bankLedger.trim();
    if (reference.length < 3 || reference.length > 100) return "Enter the completed payment reference (3 to 100 characters)";
    if (ledger.length > 100) return "The bank ledger name can be at most 100 characters";
    if (!!ledger !== !!payment.paymentDate) return "Give both the Tally bank ledger and the payment date, or neither";
    if (payment.paymentDate && !/^\d{4}-\d{2}-\d{2}$/.test(payment.paymentDate)) return "Choose a valid payment date";
    if (payment.paymentDate && payment.paymentDate > todayISO()) return "The payment date cannot be in the future";
    return null;
  }

  async function recordPayment() {
    if (!paying) return;
    const problem = paymentProblem();
    if (problem) { setPaymentError(problem); return; }
    setRunning(true);
    setSuccess(null);
    try {
      const ledger = payment.bankLedger.trim();
      await patch("/api/payroll/run", { id: paying.id, action: "record-payment", reference: payment.reference.trim(), ...(ledger ? { bankLedger: ledger, paymentDate: payment.paymentDate } : {}) });
      setPaying(null);
      await load();
      setSuccess("Payment recorded");
    } catch (e) { setPaymentError(e instanceof Error ? e.message : "Could not record payment"); }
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
      "Employer contributions": viewOf(p).employerRecorded ? viewOf(p).employerTotal : "",
      "Cost to company": viewOf(p).ctc ?? "",
      ...(isApprover ? { Warnings: viewOf(p).warnings.map((w) => w.message).join(" | ") } : {}),
    })));
  }

  function printPayslip() {
    window.print();
  }

  const viewer = isApprover ? "HR" : "EMPLOYEE";
  const views = useMemo(() => new Map<string, PayslipView>(payslips.map((p) => [p.id, parsePayslip(p, viewer)])), [payslips, viewer]);
  const viewOf = (p: Payslip) => views.get(p.id) ?? parsePayslip(p, viewer);

  if (loading) return <Spinner />;

  const monthRun = runs.find((r) => r.month === month);
  const summary = isApprover && payslips.length
    ? summarizeRun(payslips.map((p) => ({ ...p, employeeCode: p.employee.employeeCode })), monthRun?.totalsJson, "HR")
    : null;
  const shown = warningFilter
    ? payslips.filter((p) => { const w = viewOf(p).warnings; return warningFilter === "ANY" ? w.length > 0 : w.some((x) => x.code === warningFilter); })
    : payslips;
  const selectedView = selected ? viewOf(selected) : null;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Payroll</h1>
          <p className="text-sm text-slate-500">Salary + overtime pay + late/LOP deductions, India statutory or global</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input type="month" aria-label="Payroll month" value={month} onChange={(e) => { setMonth(e.target.value); setWarningFilter(""); }} className="input w-44" />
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
              {canApprove && r.month === month && r.status === "COMPLETED" && r.processedById !== userId && <button className="btn-primary mt-2" disabled={running} onClick={() => approve(r)}>Approve payroll</button>}
              {canPay && r.month === month && r.status === "LOCKED" && !r.paidAt && <button className="btn-secondary mt-2" disabled={running} onClick={() => openPayment(r)}>Record payment</button>}
              {r.month === month && r.status === "COMPLETED" && !r.paidAt && <button className="mt-2 block text-xs font-medium text-red-600" disabled={running} onClick={() => discardRun(r)}>Discard calculation</button>}
              {r.status === "FAILED" && <button className="mt-2 text-xs font-medium text-red-600" onClick={() => removeFailedRun(r.id)}>Delete and retry</button>}
            </Card>
          ))}
        </div>
      )}

      {summary && <RunSummaryCard summary={summary} filter={warningFilter} onFilter={setWarningFilter} />}

      {/* Payslips */}
      <Card title={`Payslips — ${month}`} subtitle={isApprover ? (warningFilter ? `${shown.length} of ${payslips.length} payslips · filtered by warnings` : "All employees") : "Your payslips"}>
        {payslips.length === 0 ? (
          <EmptyState title="No payslips for this month" hint={isApprover ? "Run payroll to generate" : "Payslips appear after HR runs payroll"} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px]">
              <thead className="border-b border-slate-100">
                <tr>
                  <th className="th">Employee</th>
                  <th className="th">Paid days</th>
                  <th className="th">Gross</th>
                  <th className="th">OT pay</th>
                  <th className="th">Late deduction</th>
                  <th className="th">Deductions</th>
                  <th className="th">Net pay</th>
                  <th className="th">Employer contrib.</th>
                  {isApprover && <th className="th">Warnings</th>}
                  <th className="th"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {shown.map((p) => (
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
                    <td className="td">{viewOf(p).employerRecorded ? fmtMoney(viewOf(p).employerTotal) : <span className="text-slate-400">—</span>}</td>
                    {isApprover && <td className="td"><WarningBadge count={viewOf(p).warnings.length} /></td>}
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

      {/* Record payment */}
      <Modal open={!!paying} onClose={() => setPaying(null)} title={`Record salary payment — ${paying?.month ?? ""}`}>
        <form className="space-y-3 text-sm" onSubmit={(e) => { e.preventDefault(); void recordPayment(); }}>
          <p className="text-slate-500">Records a payment already made through the bank. This does not send money. Salaries on hold stay out of the payment.</p>
          <Field label="Payment reference">
            <input className="input" required minLength={3} maxLength={100} value={payment.reference} onChange={(e) => setPayment({ ...payment, reference: e.target.value })} placeholder="Bank batch or UTR reference" />
          </Field>
          <Field label="Tally bank ledger (optional)" hint="Needed for the Tally payment voucher; give the payment date with it">
            <input className="input" maxLength={100} value={payment.bankLedger} onChange={(e) => setPayment({ ...payment, bankLedger: e.target.value })} />
          </Field>
          <Field label="Payment date">
            <input type="date" className="input" max={todayISO()} value={payment.paymentDate} onChange={(e) => setPayment({ ...payment, paymentDate: e.target.value })} />
          </Field>
          {paymentError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-red-600">{paymentError}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" onClick={() => setPaying(null)}>Cancel</button>
            <button type="submit" className="btn-primary" disabled={running}>{running ? "Saving..." : "Record payment"}</button>
          </div>
        </form>
      </Modal>

      {/* Payslip modal */}
      <Modal open={!!selected} onClose={() => setSelected(null)} title={`Payslip — ${selected?.employee.firstName} ${selected?.employee.lastName}`} wide>
        {selected && selectedView && (
          <div className="space-y-4 text-sm">
            <div className="print:hidden"><WarningList warnings={selectedView.warnings} title={isApprover ? "Warnings · for payroll review, not printed" : "Notes on this payslip"} /></div>
            <div className="print-area space-y-4">
              <div className="grid grid-cols-3 gap-3 text-center">
                <div className="rounded-lg bg-slate-50 p-3"><p className="text-xs text-slate-500">Paid days</p><p className="font-bold">{selected.paidDays}</p></div>
                <div className="rounded-lg bg-slate-50 p-3"><p className="text-xs text-slate-500">LOP days</p><p className="font-bold">{selected.lopDays}</p></div>
                <div className="rounded-lg bg-emerald-50 p-3"><p className="text-xs text-emerald-600">Net pay</p><p className="font-bold text-emerald-700">{fmtMoney(selected.netPay)}</p></div>
              </div>
              <p className="hidden print:block"><b>Nypun HRMS</b> · Payslip for {month} · {selected.employee.firstName} {selected.employee.lastName} ({selected.employee.employeeCode})</p>
              <table className="w-full">
                <thead><tr className="border-b"><th className="th">Component</th><th className="th text-right">Amount</th></tr></thead>
                <tbody className="divide-y divide-slate-50">
                  {selectedView.earnings.map((l, i) => (
                    <tr key={`e${i}`}>
                      <td className="td">{l.label}</td>
                      <td className="td text-right font-medium">{fmtMoney(l.amount)}</td>
                    </tr>
                  ))}
                  <tr className="bg-slate-50/60">
                    <td className="td font-semibold">Gross earnings</td>
                    <td className="td text-right font-semibold">{fmtMoney(selectedView.gross)}</td>
                  </tr>
                  {selectedView.deductions.map((l, i) => (
                    <tr key={`d${i}`}>
                      <td className="td text-red-600">{l.label}</td>
                      <td className="td text-right font-medium text-red-600">-{fmtMoney(l.amount)}</td>
                    </tr>
                  ))}
                  {selectedView.otherLines.map((l, i) => (
                    <tr key={`o${i}`}>
                      <td className="td text-slate-500">{l.label}{l.type ? ` (${l.type.toLowerCase()})` : ""}</td>
                      <td className="td text-right text-slate-500">{fmtMoney(l.amount)}</td>
                    </tr>
                  ))}
                  <tr className="border-t-2 border-slate-200">
                    <td className="td font-bold">Net pay</td>
                    <td className="td text-right font-bold">{fmtMoney(selected.netPay)}</td>
                  </tr>
                </tbody>
              </table>
              <EmployerContributions view={selectedView} hr={isApprover} />
              <StatutoryDetails view={selectedView} />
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
