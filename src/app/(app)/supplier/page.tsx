"use client";

/**
 * Labour-provider portal (role CONTRACTOR).
 *
 * One provider sees one screen: its own workers, their punched days for the
 * month and the supplier invoice against that roster. No employee salary, no
 * other provider, no other company.
 */
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CalendarDays, Clock, Download, Users, Wallet } from "lucide-react";
import { api, downloadCsv } from "@/lib/client";
import { Badge, Card, Field, Spinner } from "@/components/ui";
import { currentMonth, fmtMinutes, fmtMoney } from "@/lib/utils";

type Day = { date: string; status: string; inAt: string | null; outAt: string | null; workedMinutes: number; otMinutes: number };
type Worker = {
  id: string;
  name: string;
  code: string | null;
  badgeNo: string | null;
  trade: string | null;
  department: string | null;
  status: string;
  workedDays: number;
  absentDays: number;
  leaveDays: number;
  otMinutes: number;
  days: Day[];
};
type Invoice = { id: string; number: string; month: string; date: string; taxable: string; gst: string; total: string; status: string; paidAt: string | null; paymentRef: string | null };
type Payload = {
  month: string;
  contractor: { id: string; name: string; contactPerson: string | null; phone: string | null; licenseNo: string | null; isActive: boolean; company: string; currency: string; timezone: string };
  workers: Worker[];
  summary: { workers: number; workedDays: number; absentDays: number; otMinutes: number };
  invoices: Invoice[];
};

const time = (value: string | null, timeZone: string) =>
  value ? new Date(value).toLocaleTimeString("en-IN", { timeZone, hour: "2-digit", minute: "2-digit", hour12: true }) : "—";

export default function SupplierPortal() {
  const [month, setMonth] = useState(currentMonth());
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      // The server takes the provider from the session; the portal never names it.
      setData(await api<Payload>(`/api/supplier?month=${month}`));
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load your workers");
    }
  }, [month]);

  useEffect(() => {
    void load();
  }, [load]);

  if (error && !data) return <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>;
  if (!data) return <Spinner />;

  const timeZone = data.contractor.timezone || "Asia/Kolkata";
  const csv = () =>
    downloadCsv(
      `my-workers-${month}.csv`,
      data.workers.map((w) => ({
        worker: w.name,
        code: w.code ?? "",
        trade: w.trade ?? "",
        workedDays: w.workedDays,
        absent: w.absentDays,
        leave: w.leaveDays,
        overtime: fmtMinutes(w.otMinutes),
      })),
    );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">{data.contractor.name}</h1>
          <p className="text-sm text-slate-500">
            Labour provider at {data.contractor.company} · licence {data.contractor.licenseNo || "not recorded"}
            {data.contractor.phone ? ` · ${data.contractor.phone}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Month">
            <input type="month" className="input w-44" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
          </Field>
          <button className="btn-secondary" onClick={csv} disabled={!data.workers.length}>
            <Download size={15} /> Export CSV
          </button>
        </div>
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {!data.contractor.isActive && (
        <p className="flex items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <AlertTriangle size={15} /> Your provider account is inactive. Contact HR to resume work allocation.
        </p>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Card title="My workers"><span className="flex items-center gap-2 text-2xl font-bold"><Users size={18} /> {data.summary.workers}</span></Card>
        <Card title="Worked days"><span className="flex items-center gap-2 text-2xl font-bold"><CalendarDays size={18} /> {data.summary.workedDays}</span></Card>
        <Card title="Absent days"><span className="flex items-center gap-2 text-2xl font-bold"><AlertTriangle size={18} /> {data.summary.absentDays}</span></Card>
        <Card title="Overtime"><span className="flex items-center gap-2 text-2xl font-bold"><Clock size={18} /> {fmtMinutes(data.summary.otMinutes)}</span></Card>
      </div>

      <Card title={`Workers rostered · ${month}`} subtitle="Only your own workers. Pay rates and deductions stay with the client company.">
        {!data.workers.length ? (
          <p className="text-sm text-slate-500">No workers rostered for this month. Your HR contact adds them.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full whitespace-nowrap">
              <thead>
                <tr>{["Worker", "Code / badge", "Trade", "Department", "Worked", "Absent", "Leave", "OT", ""].map((h) => <th className="th" key={h}>{h}</th>)}</tr>
              </thead>
              <tbody>
                {data.workers.map((w) => (
                  <tr key={w.id}>
                    <td className="td font-medium">{w.name}</td>
                    <td className="td text-xs text-slate-500">{w.code ?? "—"}{w.badgeNo ? ` · ${w.badgeNo}` : ""}</td>
                    <td className="td">{w.trade ?? "—"}</td>
                    <td className="td">{w.department ?? "—"}</td>
                    <td className="td">{w.workedDays}</td>
                    <td className="td">{w.absentDays}</td>
                    <td className="td">{w.leaveDays}</td>
                    <td className="td">{fmtMinutes(w.otMinutes)}</td>
                    <td className="td">
                      <button className="text-brand-700" onClick={() => setOpen(open === w.id ? null : w.id)} aria-expanded={open === w.id}>
                        {open === w.id ? "Hide days" : "View days"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {open && (() => {
              const worker = data.workers.find((w) => w.id === open);
              if (!worker) return null;
              return (
                <div className="mt-3 rounded-lg border border-slate-200 p-3">
                  <p className="mb-2 text-sm font-semibold text-slate-700">{worker.name} · {month}</p>
                  {worker.days.length === 0 ? (
                    <p className="text-sm text-slate-500">No attendance recorded for this month.</p>
                  ) : (
                    <table className="w-full text-sm">
                      <thead><tr>{["Date", "Status", "In", "Out", "Worked", "OT"].map((h) => <th className="th" key={h}>{h}</th>)}</tr></thead>
                      <tbody>
                        {worker.days.map((d) => (
                          <tr key={d.date}>
                            <td className="td">{new Date(`${d.date}T00:00:00Z`).toLocaleDateString("en-IN", { day: "2-digit", month: "short" })}</td>
                            <td className="td"><Badge>{d.status}</Badge></td>
                            <td className="td">{time(d.inAt, timeZone)}</td>
                            <td className="td">{time(d.outAt, timeZone)}</td>
                            <td className="td">{d.workedMinutes ? fmtMinutes(d.workedMinutes) : "—"}</td>
                            <td className="td">{d.otMinutes ? fmtMinutes(d.otMinutes) : "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              );
            })()}
          </div>
        )}
      </Card>

      <Card title="My invoices" subtitle="Raised by the client company against your roster. Payments are recorded by the client, not here.">
        {!data.invoices.length ? (
          <p className="text-sm text-slate-500">No invoice recorded yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full whitespace-nowrap">
              <thead><tr>{["Number", "For month", "Date", "Taxable", "GST", "Total", "Status", "Payment"].map((h) => <th className="th" key={h}>{h}</th>)}</tr></thead>
              <tbody>
                {data.invoices.map((i) => (
                  <tr key={i.id}>
                    <td className="td font-medium">{i.number}</td>
                    <td className="td">{String(i.month).slice(0, 7)}</td>
                    <td className="td">{new Date(i.date).toLocaleDateString("en-IN")}</td>
                    <td className="td">{fmtMoney(i.taxable)}</td>
                    <td className="td">{fmtMoney(i.gst)}</td>
                    <td className="td font-semibold">{fmtMoney(i.total)}</td>
                    <td className="td"><Badge>{i.status}</Badge></td>
                    <td className="td text-xs text-slate-500">{i.paidAt ? `${new Date(i.paidAt).toLocaleDateString("en-IN")}${i.paymentRef ? ` · ${i.paymentRef}` : ""}` : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <p className="flex items-center gap-1 text-[11px] text-slate-500">
        <Wallet size={12} /> Worker wage amounts are not shown to providers. Your supplier invoice is the billing document.
      </p>
    </div>
  );
}
