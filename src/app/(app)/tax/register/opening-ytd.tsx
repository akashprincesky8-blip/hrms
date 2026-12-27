"use client";

import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { api, del, post } from "@/lib/client";
import { Card, EmptyState, Field, toast } from "@/components/ui";
import { fmtMoney } from "@/lib/utils";

interface Balance {
  id: string; fy: string; throughMonth: string; taxableSalary: number; tds: number; employeePf: number; professionalTax: number; note: string | null;
  employee: { id: string; employeeCode: string; name: string };
}

const blank = { employeeCode: "", throughMonth: "", taxableSalary: "", tds: "", employeePf: "", professionalTax: "", note: "" };

/**
 * Opening YTD per employee for the financial year: salary and tax this
 * company paid before its payroll ran here (POST /api/tax/opening). Payroll
 * TDS, the register projection, Form 16 Part B and full and final TDS add
 * them to the year to date.
 */
export function OpeningYtd({ fy, onChange }: { fy: string; onChange: () => void }) {
  const [rows, setRows] = useState<Balance[] | null>(null);
  const [form, setForm] = useState(blank);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setRows((await api<{ balances: Balance[] }>(`/api/tax/opening?fy=${fy}`)).balances);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [fy]);
  useEffect(() => { void load(); }, [load]);

  const amount = (value: string) => (value.trim() ? Number(value) : undefined);
  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await post("/api/tax/opening", {
        employeeCode: form.employeeCode.trim(), fy, throughMonth: form.throughMonth,
        taxableSalary: amount(form.taxableSalary) ?? 0, tds: amount(form.tds) ?? 0,
        employeePf: amount(form.employeePf), professionalTax: amount(form.professionalTax), note: form.note.trim() || null,
      });
      toast.success(`Opening YTD saved for ${form.employeeCode.trim().toUpperCase()}`);
      setForm(blank);
      await load();
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    }
    setBusy(false);
  }
  async function remove(row: Balance) {
    if (!window.confirm(`Remove the opening YTD of ${row.employee.employeeCode} for FY ${row.fy}? Payroll TDS will no longer count it.`)) return;
    try {
      await del(`/api/tax/opening?id=${row.id}`);
      await load();
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Remove failed");
    }
  }
  const edit = (row: Balance) => setForm({
    employeeCode: row.employee.employeeCode, throughMonth: row.throughMonth, taxableSalary: String(row.taxableSalary), tds: String(row.tds),
    employeePf: row.employeePf ? String(row.employeePf) : "", professionalTax: row.professionalTax ? String(row.professionalTax) : "", note: row.note ?? "",
  });
  const set = (key: keyof typeof blank) => (e: ChangeEvent<HTMLInputElement>) => setForm({ ...form, [key]: e.target.value });

  return (
    <Card title={`Opening YTD · FY ${fy}`} subtitle="Salary and TDS this company paid before payroll ran in this system (for example April to October when the first run here is November). Payroll TDS projects the year from these figures, and Form 16 and full and final TDS include them. Enter them before the first run here.">
      {error && <p role="alert" className="mb-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
      <form onSubmit={save} className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Employee code"><input className="input" required value={form.employeeCode} onChange={set("employeeCode")} /></Field>
        <Field label="Up to month" hint="Last month paid outside this system"><input className="input" type="month" required value={form.throughMonth} onChange={set("throughMonth")} /></Field>
        <Field label="Taxable salary paid (₹)" hint="Gross less loss of pay"><input className="input" type="number" min="0" step="0.01" required value={form.taxableSalary} onChange={set("taxableSalary")} /></Field>
        <Field label="TDS deducted (₹)"><input className="input" type="number" min="0" step="0.01" required value={form.tds} onChange={set("tds")} /></Field>
        <Field label="Employee PF deducted (₹, optional)"><input className="input" type="number" min="0" step="0.01" value={form.employeePf} onChange={set("employeePf")} /></Field>
        <Field label="Professional tax deducted (₹, optional)"><input className="input" type="number" min="0" step="0.01" value={form.professionalTax} onChange={set("professionalTax")} /></Field>
        <Field label="Source / note (optional)"><input className="input" maxLength={500} value={form.note} onChange={set("note")} placeholder="e.g. old payroll register Apr-Oct" /></Field>
        <button className="btn-primary" disabled={busy}>{busy ? "Saving..." : "Save opening YTD"}</button>
      </form>
      <div className="mt-4">
        {rows && rows.length === 0 && <EmptyState title="No opening YTD entered for this year" hint="Needed only for employees paid by this company earlier in the year, before payroll ran here." />}
        {rows && rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs text-slate-500"><th className="py-2">Employee</th><th>Up to</th><th className="text-right">Taxable salary</th><th className="text-right">TDS</th><th className="text-right">PF</th><th className="text-right">PT</th><th /></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td className="py-2"><span className="font-medium text-slate-800">{row.employee.name}</span> <span className="text-xs text-slate-500">{row.employee.employeeCode}</span>{row.note && <p className="text-xs text-slate-500">{row.note}</p>}</td>
                    <td>{row.throughMonth}</td>
                    <td className="text-right">{fmtMoney(row.taxableSalary)}</td>
                    <td className="text-right">{fmtMoney(row.tds)}</td>
                    <td className="text-right">{fmtMoney(row.employeePf)}</td>
                    <td className="text-right">{fmtMoney(row.professionalTax)}</td>
                    <td className="text-right whitespace-nowrap"><button type="button" className="btn-secondary" onClick={() => edit(row)}>Edit</button> <button type="button" className="btn-secondary" onClick={() => void remove(row)}>Remove</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Card>
  );
}
