"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import { Download, FileSpreadsheet } from "lucide-react";
import { api } from "@/lib/client";
import { Badge, Card, EmptyState, Spinner } from "@/components/ui";
import { fmtMoney } from "@/lib/utils";
import { OpeningYtd } from "./opening-ytd";

interface MonthCell { month: string; gross: number | null; taxable: number | null; tds: number | null; status: string | null }
interface Row {
  employee: { id: string; employeeCode: string; name: string; pan: string | null; location: string | null };
  regime: "OLD" | "NEW"; declarationStatus: string | null; months: MonthCell[];
  totals: { gross: number; taxable: number; tds: number };
  previousEmployer: { income: number; tds: number } | null;
  /** Paid full and final settlement of the year. */
  settlement: { gross: number; exemptGratuity: number; exemptLeave: number; taxable: number; tds: number } | null;
  /** Opening YTD (paid before payroll ran here), included in the totals. */
  opening: { throughMonth: string; salary: number; tds: number; pf: number; pt: number } | null;
  projectedAnnualGross: number; projectedTax: number | null; balance: number | null; source: string;
}
interface Data { fy: string; current: string; months: string[]; rows: Row[]; sources: { OLD: string | null; NEW: string | null }; note: string }

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthLabel = (m: string) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(2, 4)}`;
const shift = (fy: string, n: number) => { const s = Number(fy.slice(0, 4)) + n; return `${s}-${String((s + 1) % 100).padStart(2, "0")}`; };

export default function TdsRegisterPage() {
  const [fy, setFy] = useState("");
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api<Data>(`/api/tax/register${fy ? `?fy=${fy}` : ""}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [fy]);
  useEffect(() => { void load(); }, [load]);

  const totals = data?.rows.reduce((t, r) => ({ taxable: t.taxable + r.totals.taxable, tds: t.tds + r.totals.tds }), { taxable: 0, tds: 0 });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold text-slate-800"><FileSpreadsheet size={18} /> TDS register</h1>
          <p className="text-sm text-slate-500">Salary and tax deducted per employee and month, from completed and approved payroll.</p>
        </div>
        <div className="flex items-center gap-2">
          {data && (
            <select className="input w-auto" value={data.fy} onChange={(e) => setFy(e.target.value)} aria-label="Financial year">
              {[shift(data.current, -2), shift(data.current, -1), data.current].map((o) => <option key={o} value={o}>FY {o}</option>)}
            </select>
          )}
          {data && data.rows.length > 0 && <a className="btn-secondary" href={`/api/tax/register?fy=${data.fy}&format=csv`}><Download size={14} /> CSV</a>}
        </div>
      </div>
      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
      {!data && !error && <Spinner />}
      {data && (
        <>
          <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900">
            {data.note} New regime rates: {data.sources.NEW ?? "none"}. Old regime rates: {data.sources.OLD ?? "no published rule (not computed)"}.
          </p>
          <Card>
            {data.rows.length === 0 ? <EmptyState title="No payroll in this financial year" hint="Employees appear once a payroll run for the year is completed or approved." /> : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-slate-500">
                      <th className="py-2">Employee</th><th>PAN</th><th>Regime</th><th className="text-right">Taxable gross</th><th className="text-right">TDS deducted</th>
                      <th className="text-right">Projected tax <Badge tone="amber">est.</Badge></th><th className="text-right">Balance</th><th />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.rows.map((r) => (
                      <Fragment key={r.employee.id}>
                        <tr>
                          <td className="py-2"><span className="font-medium text-slate-800">{r.employee.name}</span> <span className="text-xs text-slate-500">{r.employee.employeeCode}{r.employee.location ? ` · ${r.employee.location}` : ""}</span></td>
                          <td className="font-mono text-xs">{r.employee.pan ?? <span className="text-red-600">missing</span>}</td>
                          <td>{r.regime === "OLD" ? "Old" : "New"}{r.declarationStatus ? <span className="ml-1 text-xs text-slate-500">({r.declarationStatus.toLowerCase()})</span> : null}</td>
                          <td className="text-right">{fmtMoney(r.totals.taxable)}</td>
                          <td className="text-right">{fmtMoney(r.totals.tds)}</td>
                          <td className="text-right" title={r.source}>{r.projectedTax == null ? <span className="text-xs text-amber-700">not computed</span> : fmtMoney(r.projectedTax)}</td>
                          <td className="text-right">{r.balance == null ? "—" : fmtMoney(r.balance)}</td>
                          <td className="text-right"><button type="button" className="btn-secondary" aria-expanded={open === r.employee.id} onClick={() => setOpen(open === r.employee.id ? null : r.employee.id)}>Months</button></td>
                        </tr>
                        {open === r.employee.id && (
                          <tr>
                            <td colSpan={8} className="bg-slate-50 p-3">
                              <div className="grid grid-cols-3 gap-2 text-xs sm:grid-cols-6 lg:grid-cols-12">
                                {r.months.map((m) => (
                                  <div key={m.month} className="rounded border border-slate-200 bg-white p-2">
                                    <p className="font-semibold text-slate-700">{monthLabel(m.month)}</p>
                                    {m.tds == null ? <p className="text-slate-400">no payroll</p> : (
                                      <><p>Gross {fmtMoney(m.gross ?? 0)}</p><p>Taxable {fmtMoney(m.taxable ?? 0)}</p><p className="font-medium">TDS {fmtMoney(m.tds)}</p></>
                                    )}
                                  </div>
                                ))}
                              </div>
                              {r.settlement && <p className="mt-2 text-xs text-slate-600">Full and final settlement: taxable {fmtMoney(r.settlement.taxable)} (of {fmtMoney(r.settlement.gross)}; exempt gratuity {fmtMoney(r.settlement.exemptGratuity)}, leave {fmtMoney(r.settlement.exemptLeave)}), TDS {fmtMoney(r.settlement.tds)}. Included in the totals.</p>}
                              {r.opening && <p className="mt-2 text-xs text-slate-600">Opening YTD to {r.opening.throughMonth} (paid before payroll ran here): taxable salary {fmtMoney(r.opening.salary)}, TDS {fmtMoney(r.opening.tds)}. Included in the totals.</p>}
                              {r.previousEmployer && <p className="mt-2 text-xs text-slate-600">Previous employer: salary {fmtMoney(r.previousEmployer.income)}, TDS {fmtMoney(r.previousEmployer.tds)}</p>}
                              <p className="mt-1 text-[11px] text-slate-400">{r.source}</p>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    ))}
                  </tbody>
                  {totals && (
                    <tfoot><tr className="border-t border-slate-200 font-semibold"><td className="py-2" colSpan={3}>Total ({data.rows.length})</td><td className="text-right">{fmtMoney(totals.taxable)}</td><td className="text-right">{fmtMoney(totals.tds)}</td><td colSpan={3} /></tr></tfoot>
                  )}
                </table>
              </div>
            )}
          </Card>
          <OpeningYtd fy={data.fy} onChange={() => void load()} />
        </>
      )}
    </div>
  );
}
