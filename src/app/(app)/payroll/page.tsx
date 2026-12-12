"use client";

import { useCallback, useEffect, useState } from "react";
import { Banknote, Play, FileText, Download, Printer } from "lucide-react";
import { api, post, del, downloadCsv } from "@/lib/client";
import { Card, Badge, Spinner, Modal, EmptyState } from "@/components/ui";
import { fmtMoney, currentMonth, fmtInstantDate } from "@/lib/utils";

function previousMonth(month: string): string {
  const [y, m] = month.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

interface Run {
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
    lines?: { code: string; name: string; type: string; amount: number }[];
  } | null;
  employee: { firstName: string; lastName: string; employeeCode: string; department?: { name: string } | null };
}

export default function PayrollPage() {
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
      const data = await api<{ runs: Run[]; payslips: Payslip[]; isApprover: boolean }>(`/api/payroll/payslips?month=${month}`);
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
      setSuccess(`Payroll completed: ${res.payslips} payslips, net ₹${res.totalNet.toLocaleString("en-IN")}`);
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

      {/* Runs */}
      {isApprover && runs.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {runs.slice(0, 4).map((r) => (
            <Card key={r.id}>
              <div className="flex items-center justify-between">
                <span className="rounded-lg bg-brand-50 p-2 text-brand-600"><Banknote size={18} /></span>
                <Badge tone={r.status === "COMPLETED" ? "green" : "amber"}>{r.status}</Badge>
              </div>
              <p className="mt-2 font-semibold">{r.month}</p>
              <p className="text-xs text-slate-500">
                {r.totalsJson?.employees ?? 0} employees · net {fmtMoney(r.totalsJson?.totalNet ?? 0)}
                {r.totalsJson?.totalOtPay ? ` · OT ${fmtMoney(r.totalsJson.totalOtPay)}` : ""}
              </p>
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
                  <th className="th">Late/LOP</th>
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
              <p className="text-[11px] text-slate-400">Generated {fmtInstantDate(selected.payrollRun?.processedAt ?? new Date())} · statutory deductions as per company payroll rules</p>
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
