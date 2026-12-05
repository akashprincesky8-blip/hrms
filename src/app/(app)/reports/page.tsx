"use client";

import { useCallback, useEffect, useState } from "react";
import { Download } from "lucide-react";
import { api, downloadCsv } from "@/lib/client";
import { Card, Spinner, EmptyState } from "@/components/ui";
import { currentMonth } from "@/lib/utils";

const TABS = [
  { key: "attendance", label: "Attendance summary" },
  { key: "late", label: "Late arrivals" },
  { key: "overtime", label: "Overtime" },
];

export default function ReportsPage() {
  const [type, setType] = useState("attendance");
  const [month, setMonth] = useState(currentMonth());
  const [rows, setRows] = useState<Record<string, unknown>[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api<{ rows: Record<string, unknown>[] }>(`/api/reports?month=${month}&type=${type}`);
      setRows(data.rows);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
    setLoading(false);
  }, [month, type]);

  useEffect(() => {
    load();
  }, [load]);

  const columns = rows.length > 0 ? Object.keys(rows[0]).filter((k) => k !== "byType") : [];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Reports</h1>
          <p className="text-sm text-slate-500">Per-employee monthly analytics with CSV export</p>
        </div>
        <div className="flex gap-2">
          <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="input w-44" />
          <button className="btn-secondary" onClick={() => downloadCsv(`${type}-${month}.csv`, rows)} disabled={rows.length === 0}>
            <Download size={15} /> Export CSV
          </button>
        </div>
      </div>

      <div className="flex gap-1 rounded-xl bg-white p-1 shadow-card w-fit">
        {TABS.map((t) => (
          <button
            key={t.key}
            onClick={() => setType(t.key)}
            className={`rounded-lg px-3.5 py-1.5 text-sm font-medium transition ${
              type === t.key ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-100"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}

      <Card>
        {loading ? (
          <Spinner />
        ) : rows.length === 0 ? (
          <EmptyState title="No data for this month" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px]">
              <thead className="border-b border-slate-100">
                <tr>{columns.map((c) => <th key={c} className="th">{c.replace(/([A-Z])/g, " $1").trim()}</th>)}</tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {rows.map((r, i) => (
                  <tr key={i} className="hover:bg-slate-50/60">
                    {columns.map((c) => (
                      <td key={c} className="td">
                        {typeof r[c] === "boolean" ? (r[c] ? "Yes" : "No") : String(r[c] ?? "—")}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
