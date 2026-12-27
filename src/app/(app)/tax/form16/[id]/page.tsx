"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { ArrowLeft, Download, Printer } from "lucide-react";
import { api } from "@/lib/client";
import { Badge, Spinner } from "@/components/ui";
import { fmtDate, fmtInstantDate, fmtMoney } from "@/lib/utils";

interface PartB {
  label: string; fy: string; assessmentYear: string; preparedAt: string;
  employer: { name: string; address: string | null; tan: string | null; pan: string | null; note: string };
  employee: { employeeCode: string; name: string; pan: string | null; designation: string | null; periodFrom: string; periodTo: string };
  regime: "OLD" | "NEW"; declarationStatus: string | null;
  salary: { section17_1: number; section17_2: number; section17_3: number; fromPreviousEmployer: number; total: number };
  exemptionsSection10: { bySection: Record<string, number>; total: number };
  deductionsSection16: { standardDeduction: number; total: number };
  incomeChargeableSalaries: number;
  houseProperty: { section24B: number };
  grossTotalIncome: number;
  chapterVIA: { bySection: Record<string, number>; total: number };
  taxableIncome: number;
  tax: { onTotalIncome: number; rebate87A: number; surcharge: number; cess: number; total: number; relief89: number; netPayable: number };
  tdsDeducted: { quarters: { quarter: string; months: string[]; amount: number }[]; total: number; previousEmployer: number; opening?: { throughMonth: string; amount: number } };
  balance: number;
  rulesSource: string;
  notes: string[];
}
interface Data {
  form16: { id: string; fy: string; status: "DRAFT" | "RELEASED" | "WITHDRAWN"; certificateNo: string | null; partBGeneratedAt: string | null; releasedAt: string | null; releasedBy: string | null; blockers: string[] };
  employee: { employeeCode: string; name: string; pan: string | null };
  partA: { id: string; url: string; uploadedAt: string } | null;
  partB: PartB | null;
  partBLabel: string;
  approvals: { id: string; status: string; createdAt: string; requestedBy: string | null; actions: { decision: string; comment: string | null; createdAt: string; by: string | null }[] }[];
  viewer: { manager: boolean; own: boolean };
}

const SECTION_NAMES: Record<string, string> = {
  HRA: "House rent allowance u/s 10(13A)", LTA: "Leave travel concession u/s 10(5)", "80C": "Section 80C", "80CCD1B": "Section 80CCD(1B)",
  "80CCD2": "Section 80CCD(2)", "80D": "Section 80D", "80DD": "Section 80DD", "80DDB": "Section 80DDB", "80E": "Section 80E", "80EEA": "Section 80EEA",
  "80G": "Section 80G", "80GG": "Section 80GG", "80TTA": "Section 80TTA", "80TTB": "Section 80TTB", "80U": "Section 80U",
};

function Line({ n, label, value, strong }: { n?: string; label: ReactNode; value: number; strong?: boolean }) {
  return (
    <tr className={strong ? "font-semibold" : undefined}>
      <td className="w-10 border border-slate-300 px-2 py-1 text-xs text-slate-500">{n}</td>
      <td className="border border-slate-300 px-2 py-1">{label}</td>
      <td className="w-40 border border-slate-300 px-2 py-1 text-right tabular-nums">{fmtMoney(value)}</td>
    </tr>
  );
}

export default function Form16View() {
  const { id } = useParams<{ id: string }>();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<Data>(`/api/tax/form16/${encodeURIComponent(id)}`).then(setData).catch((e) => setError(e instanceof Error ? e.message : "Failed to load"));
  }, [id]);

  if (error) return <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>;
  if (!data) return <Spinner />;
  const b = data.partB;
  const f = data.form16;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
        <Link href="/tax/form16" className="btn-secondary"><ArrowLeft size={14} /> Form 16</Link>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={f.status === "RELEASED" ? "green" : f.status === "WITHDRAWN" ? "red" : "slate"}>{f.status === "RELEASED" ? "Released" : f.status === "WITHDRAWN" ? "Withdrawn" : "Draft (not visible to the employee)"}</Badge>
          {data.partA ? <a className="btn-secondary" href={data.partA.url}><Download size={14} /> Part A (TRACES PDF)</a> : <span className="text-xs text-amber-700">Part A not uploaded</span>}
          {b && <button type="button" className="btn-primary" onClick={() => window.print()}><Printer size={14} /> Print Part B</button>}
        </div>
      </div>
      {data.viewer.manager && f.blockers.length > 0 && <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 print:hidden">Before release: {f.blockers.join(", ")}.</p>}
      {data.viewer.manager && data.approvals.length > 0 && (
        <div className="rounded-lg border border-slate-200 bg-white p-3 text-xs text-slate-600 print:hidden">
          <p className="mb-1 font-semibold text-slate-700">Release approvals</p>
          {data.approvals.map((a) => (
            <p key={a.id}>{fmtInstantDate(a.createdAt)} · requested by {a.requestedBy ?? "—"} · {a.status.toLowerCase()}{a.actions.map((x) => ` · ${x.decision.toLowerCase()} by ${x.by ?? "—"}${x.comment ? ` (${x.comment})` : ""}`).join("")}</p>
          ))}
        </div>
      )}

      {!b ? <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">Part B has not been prepared yet.</p> : (
        <article className="mx-auto max-w-4xl space-y-4 rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-800 print:border-0 print:p-0 print:shadow-none">
          <header className="space-y-1 text-center">
            <h1 className="text-base font-bold">FORM NO. 16 — PART B (Annexure)</h1>
            <p className="text-xs">Details of salary paid and tax deducted · Financial year {b.fy} · Assessment year {b.assessmentYear}</p>
            <p className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-900">{data.partBLabel}</p>
            {f.certificateNo && <p className="text-xs">TRACES Part A certificate no. {f.certificateNo}</p>}
          </header>

          <section className="grid gap-3 sm:grid-cols-2">
            <div className="rounded border border-slate-300 p-3">
              <p className="text-xs font-semibold uppercase text-slate-500">Employer</p>
              <p className="font-medium">{b.employer.name}</p>
              {b.employer.address && <p className="whitespace-pre-line text-xs">{b.employer.address}</p>}
              <p className="text-xs text-slate-500">{b.employer.note}</p>
            </div>
            <div className="rounded border border-slate-300 p-3">
              <p className="text-xs font-semibold uppercase text-slate-500">Employee</p>
              <p className="font-medium">{b.employee.name} ({b.employee.employeeCode})</p>
              <p className="text-xs">PAN: {data.employee.pan ?? b.employee.pan ?? "not recorded"}</p>
              {b.employee.designation && <p className="text-xs">Designation: {b.employee.designation}</p>}
              <p className="text-xs">Period with employer: {fmtDate(b.employee.periodFrom)} to {fmtDate(b.employee.periodTo)}</p>
              <p className="text-xs">Tax regime: {b.regime === "NEW" ? "New regime (section 115BAC)" : "Old regime"}</p>
            </div>
          </section>

          <table className="w-full border-collapse">
            <tbody>
              <Line n="1(a)" label="Salary as per provisions contained in section 17(1)" value={b.salary.section17_1} />
              <Line n="1(b)" label="Value of perquisites u/s 17(2)" value={b.salary.section17_2} />
              <Line n="1(c)" label="Profits in lieu of salary u/s 17(3)" value={b.salary.section17_3} />
              {b.salary.fromPreviousEmployer > 0 && <Line n="1(e)" label="Salary from previous employer(s)" value={b.salary.fromPreviousEmployer} />}
              <Line n="1" label="Total gross salary" value={b.salary.total} strong />
              {Object.entries(b.exemptionsSection10.bySection).map(([s, v]) => <Line key={s} n="2" label={`Less: ${SECTION_NAMES[s] ?? s}`} value={v} />)}
              <Line n="2" label="Total exemptions u/s 10" value={b.exemptionsSection10.total} />
              <Line n="4(a)" label="Standard deduction u/s 16(ia)" value={b.deductionsSection16.standardDeduction} />
              <Line n="6" label="Income chargeable under the head “Salaries”" value={b.incomeChargeableSalaries} strong />
              {b.houseProperty.section24B !== 0 && <Line n="7(a)" label="Income (loss) from house property: interest u/s 24(b)" value={b.houseProperty.section24B} />}
              <Line n="9" label="Gross total income" value={b.grossTotalIncome} strong />
              {Object.entries(b.chapterVIA.bySection).map(([s, v]) => <Line key={s} n="10" label={`Deduction: ${SECTION_NAMES[s] ?? s}`} value={v} />)}
              <Line n="11" label="Aggregate of deductions under Chapter VI-A" value={b.chapterVIA.total} />
              <Line n="12" label="Total taxable income" value={b.taxableIncome} strong />
              <Line n="13" label="Tax on total income" value={b.tax.onTotalIncome} />
              <Line n="14" label="Rebate u/s 87A" value={b.tax.rebate87A} />
              <Line n="15" label="Surcharge" value={b.tax.surcharge} />
              <Line n="16" label="Health and education cess" value={b.tax.cess} />
              <Line n="17" label="Tax payable" value={b.tax.total} strong />
              <Line n="18" label="Relief u/s 89" value={b.tax.relief89} />
              <Line n="19" label="Net tax payable" value={b.tax.netPayable} strong />
            </tbody>
          </table>

          <section>
            <p className="mb-1 font-semibold">Tax deducted from salary (from payroll)</p>
            <table className="w-full border-collapse text-xs">
              <thead><tr><th className="border border-slate-300 px-2 py-1 text-left">Quarter</th><th className="border border-slate-300 px-2 py-1 text-left">Months</th><th className="border border-slate-300 px-2 py-1 text-right">TDS deducted</th></tr></thead>
              <tbody>
                {b.tdsDeducted.quarters.map((q) => (
                  <tr key={q.quarter}><td className="border border-slate-300 px-2 py-1">{q.quarter}</td><td className="border border-slate-300 px-2 py-1">{q.months.join(", ") || "—"}</td><td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{fmtMoney(q.amount)}</td></tr>
                ))}
                {b.tdsDeducted.opening && <tr><td className="border border-slate-300 px-2 py-1" colSpan={2}>Opening YTD, months to {b.tdsDeducted.opening.throughMonth} (before payroll in this system)</td><td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{fmtMoney(b.tdsDeducted.opening.amount)}</td></tr>}
                {b.tdsDeducted.previousEmployer > 0 && <tr><td className="border border-slate-300 px-2 py-1" colSpan={2}>Previous employer</td><td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{fmtMoney(b.tdsDeducted.previousEmployer)}</td></tr>}
                <tr className="font-semibold"><td className="border border-slate-300 px-2 py-1" colSpan={2}>Total</td><td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{fmtMoney(b.tdsDeducted.total + b.tdsDeducted.previousEmployer)}</td></tr>
                <tr><td className="border border-slate-300 px-2 py-1" colSpan={2}>{b.balance >= 0 ? "Tax payable less TDS (shortfall)" : "TDS more than tax payable (refund due on filing)"}</td><td className="border border-slate-300 px-2 py-1 text-right tabular-nums">{fmtMoney(Math.abs(b.balance))}</td></tr>
              </tbody>
            </table>
          </section>

          <section className="space-y-1 text-xs text-slate-600">
            {b.notes.map((n) => <p key={n}>• {n}</p>)}
            <p>Prepared {fmtInstantDate(b.preparedAt)}{f.releasedAt ? ` · released ${fmtInstantDate(f.releasedAt)}${f.releasedBy ? ` (approved by ${f.releasedBy})` : ""}` : ""}.</p>
          </section>
        </article>
      )}
    </div>
  );
}
