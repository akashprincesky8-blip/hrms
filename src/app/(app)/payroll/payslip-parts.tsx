"use client";

import { AlertTriangle } from "lucide-react";
import { Badge, Card } from "@/components/ui";
import { fmtMoney } from "@/lib/utils";
import type { PayslipView, RunSummary, SlipWarning } from "@/lib/payslip-view";

export function WarningBadge({ count }: { count: number }) {
  if (!count) return <span className="text-slate-400">—</span>;
  return <Badge tone="amber">{count} warning{count === 1 ? "" : "s"}</Badge>;
}

export function WarningList({ warnings, title = "Warnings" }: { warnings: SlipWarning[]; title?: string }) {
  if (!warnings.length) return null;
  return (
    <div className="rounded-lg bg-amber-50 p-3 text-xs leading-5 text-amber-900">
      <p className="mb-1 flex items-center gap-1 font-semibold"><AlertTriangle size={13} /> {title}</p>
      <ul className="space-y-1">
        {warnings.map((w, i) => (
          <li key={`${w.code}-${i}`}><span className="font-medium">{w.label}:</span> {w.message}</li>
        ))}
      </ul>
    </div>
  );
}

/** Employer contributions and cost to company of one payslip (printed with it). */
export function EmployerContributions({ view, hr }: { view: PayslipView; hr: boolean }) {
  if (!view.employerRecorded) {
    return <p className="rounded-lg bg-slate-50 p-3 text-xs text-slate-500">Employer contributions were not recorded on this payslip.</p>;
  }
  return (
    <div className="rounded-lg bg-slate-50 p-3 text-xs leading-6">
      <b>Employer contributions · paid by the company, not deducted from net pay</b>
      {view.employer.length === 0 ? <p className="text-slate-500">None this month</p> : (
        <table className="mt-1 w-full">
          <tbody>
            {view.employer.map((e) => (
              <tr key={e.code}><td className="py-0.5">{e.label}</td><td className="py-0.5 text-right font-medium">{fmtMoney(e.amount)}</td></tr>
            ))}
            <tr className="border-t border-slate-200"><td className="py-0.5 font-semibold">Total employer contributions</td><td className="py-0.5 text-right font-semibold">{fmtMoney(view.employerTotal)}</td></tr>
          </tbody>
        </table>
      )}
      <p className="mt-1">
        Cost to company this month {fmtMoney(view.ctc ?? 0)}
        <span className="text-slate-500"> (gross {fmtMoney(view.gross)}{view.lop ? ` less LOP ${fmtMoney(view.lop)}` : ""} + employer contributions)</span>
      </p>
      {view.scheduleCtc && (
        <p className="text-slate-500">{hr ? "Schedule CTC" : "Your CTC"} at full attendance {fmtMoney(view.scheduleCtc.monthly)} a month · {fmtMoney(view.scheduleCtc.annual)} a year</p>
      )}
    </div>
  );
}

/** Statutory wages (printed) and, for HR, rate sources and other recorded details (screen only). */
export function StatutoryDetails({ view }: { view: PayslipView }) {
  const internal = [...view.statutoryInternal, ...view.extras];
  if (!view.statutory.length && !internal.length) return null;
  return (
    <div className="space-y-2 text-xs">
      {view.statutory.length > 0 && (
        <div className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg border border-slate-100 p-3 sm:grid-cols-3">
          {view.statutory.map((d) => <p key={d.code}><span className="text-slate-500">{d.label}: </span>{d.value}</p>)}
        </div>
      )}
      {internal.length > 0 && (
        <details className="rounded-lg border border-slate-100 p-3 print:hidden">
          <summary className="cursor-pointer font-medium text-slate-600">Statutory sources and calculation details (HR only)</summary>
          <div className="mt-2 space-y-1">
            {internal.map((d, i) => <p key={`${d.code}-${i}`}><span className="text-slate-500">{d.label}: </span>{d.value}</p>)}
          </div>
        </details>
      )}
    </div>
  );
}

/** Run totals (gross, employer contributions, CTC) and the warnings summary with a filter. */
export function RunSummaryCard({ summary, filter, onFilter }: { summary: RunSummary; filter: string; onFilter: (code: string) => void }) {
  const chip = (code: string, label: string, count: number) => (
    <button key={code} type="button" onClick={() => onFilter(filter === code ? "" : code)}
      className={`rounded-full px-2.5 py-1 text-xs font-medium ${filter === code ? "bg-amber-600 text-white" : "bg-amber-100 text-amber-800 hover:bg-amber-200"}`}>
      {label} · {count}
    </button>
  );
  return (
    <Card title="Run totals and warnings" subtitle={`${summary.slips} payslips${summary.calculationVersion ? ` · calculation v${summary.calculationVersion}` : ""}`}>
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="space-y-2 text-sm">
          <div className="grid grid-cols-3 gap-3 text-center">
            <div className="rounded-lg bg-slate-50 p-3"><p className="text-xs text-slate-500">Gross</p><p className="font-bold">{fmtMoney(summary.gross)}</p></div>
            <div className="rounded-lg bg-slate-50 p-3"><p className="text-xs text-slate-500">Employer contributions</p><p className="font-bold">{fmtMoney(summary.employerTotal)}</p></div>
            <div className="rounded-lg bg-brand-50 p-3"><p className="text-xs text-brand-600">Cost to company</p><p className="font-bold text-brand-700">{fmtMoney(summary.ctc)}</p></div>
          </div>
          {summary.employer.length > 0 && (
            <p className="text-xs leading-5 text-slate-600">{summary.employer.map((e) => `${e.label} ${fmtMoney(e.amount)}`).join(" · ")}</p>
          )}
          <p className="text-[11px] text-slate-500">
            Cost to company = gross after LOP + employer contributions
            {summary.slipsWithoutEmployerData ? `; ${summary.slipsWithoutEmployerData} older payslip${summary.slipsWithoutEmployerData === 1 ? "" : "s"} without employer data excluded` : ""}.
          </p>
        </div>
        <div className="space-y-2 text-sm">
          {summary.slipsWithWarnings === 0 && summary.runWarnings.length === 0 ? (
            <p className="text-slate-500">No warnings in this run.</p>
          ) : (
            <>
              <p>
                <span className="font-semibold text-amber-800">{summary.slipsWithWarnings} of {summary.slips} payslips</span> have warnings
                {summary.recordedWarningCount !== null ? ` · ${summary.recordedWarningCount} recorded in the run` : ""}
              </p>
              <div className="flex flex-wrap gap-2">
                {summary.slipsWithWarnings > 0 && chip("ANY", "Any warning", summary.slipsWithWarnings)}
                {summary.byKind.map((k) => chip(k.code, k.label, k.slips))}
                {filter && <button type="button" className="text-xs font-medium text-slate-500 underline" onClick={() => onFilter("")}>Show all</button>}
              </div>
              {summary.runWarnings.length > 0 && (
                <details>
                  <summary className="cursor-pointer text-xs font-medium text-slate-600">{summary.runWarnings.length} run-level warning{summary.runWarnings.length === 1 ? "" : "s"}</summary>
                  <div className="mt-2"><WarningList warnings={summary.runWarnings} title="Not tied to a payslip" /></div>
                </details>
              )}
            </>
          )}
        </div>
      </div>
    </Card>
  );
}
