"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft, Rocket, Search, Send } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { cn, fmtDate } from "@/lib/utils";
import { APPRAISAL_TONE, CYCLE_LABEL, CYCLE_TONE, type SlabRow, type WeightRow } from "../../_lib/ui";

interface Row {
  id: string; status: string; statusLabel: string;
  employee: { id: string; employeeCode: string; name: string; department: string | null; designation: string | null; manager: string | null };
  selfScore: number | null; managerScore: number | null; finalScore: number | null; slab: string | null; finalRating: number | null;
  recommendedIncrementPct: number | null; slabIncrementPct: number | null; scoreOverridden: boolean; incrementOverridden: boolean;
  effectiveFrom: string | null; rejectionNote: string | null; approvalRequestId: string | null;
  increment: { id: string; status: string; effectiveFrom: string } | null;
}
interface Distribution { slabs: { label: string; rating: number; min: number; max: number; count: number }[]; unscored: number; scored: number }
interface GridView {
  cycle: { id: string; name: string; status: string; periodFrom: string; periodTo: string; weightage: WeightRow[]; slabs: SlabRow[]; configLocked: boolean };
  appraisals?: Row[];
  distribution?: { final: Distribution; provisional: Distribution };
  eligible?: number;
  viewer: { canManage: boolean; canCalibrate: boolean };
}

const FILTERS = [
  { value: "", label: "All" }, { value: "GOALS", label: "Goals" }, { value: "REVIEW", label: "In review" },
  { value: "CALIBRATION", label: "To calibrate" }, { value: "PENDING_APPROVAL", label: "Awaiting approval" }, { value: "APPROVED", label: "Final" },
];
const inFilter = (status: string, filter: string) =>
  !filter ? true
    : filter === "GOALS" ? ["GOAL_SETTING", "GOALS_SUBMITTED"].includes(status)
      : filter === "REVIEW" ? ["GOALS_APPROVED", "SELF_SUBMITTED"].includes(status)
        : status === filter;

export default function CalibrationGridPage() {
  const { id } = useParams<{ id: string }>();
  const [view, setView] = useState<GridView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [q, setQ] = useState("");
  const [mode, setMode] = useState<"final" | "provisional">("provisional");
  const [busy, setBusy] = useState(false);
  const [launching, setLaunching] = useState(false);

  const load = useCallback(async () => {
    try {
      setView(await api<GridView>(`/api/performance/cycles/${encodeURIComponent(id)}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  const rows = useMemo(() => (view?.appraisals ?? []).filter((r) => inFilter(r.status, filter) && (!q.trim() || `${r.employee.name} ${r.employee.employeeCode}`.toLowerCase().includes(q.trim().toLowerCase()))), [view, filter, q]);
  const ready = (view?.appraisals ?? []).filter((r) => r.status === "CALIBRATION" && r.finalScore != null);

  async function launch() {
    setBusy(true);
    try {
      const result = await post<{ launched: number; skipped: number }>("/api/performance/appraisals", { cycleId: id });
      toast.success(`Launched ${result.launched} appraisal${result.launched === 1 ? "" : "s"}`);
      setLaunching(false);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Launch failed");
    }
    setBusy(false);
  }

  async function submitAll() {
    setBusy(true);
    let sent = 0;
    for (const row of ready) {
      try {
        await post(`/api/performance/appraisals/${encodeURIComponent(row.id)}`, { action: "submit" });
        sent++;
      } catch (e) {
        toast.error(`${row.employee.name}: ${e instanceof Error ? e.message : "submit failed"}`);
      }
    }
    if (sent) toast.success(`Sent ${sent} for approval`);
    await load();
    setBusy(false);
  }

  if (error) return <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>;
  if (!view) return <Spinner />;
  const { cycle } = view;
  const dist = view.distribution?.[mode];
  const total = dist ? dist.scored + dist.unscored : 0;
  const canLaunch = view.viewer.canCalibrate && ["DRAFT", "OPEN", "REVIEW"].includes(cycle.status) && (view.eligible ?? 0) > 0;

  return (
    <div className="space-y-4">
      <Link href="/performance/cycles" className="inline-flex items-center gap-1 text-sm text-brand-700 hover:underline"><ArrowLeft size={14} /> Appraisal cycles</Link>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">{cycle.name}</h1>
          <p className="text-sm text-slate-500">{fmtDate(cycle.periodFrom)} to {fmtDate(cycle.periodTo)} · {cycle.weightage.map((w) => `${w.label} ${w.weight}%`).join(", ")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={CYCLE_TONE[cycle.status] ?? "slate"}>{CYCLE_LABEL[cycle.status] ?? cycle.status}</Badge>
          {canLaunch && <button className="btn-secondary" disabled={busy} onClick={() => setLaunching(true)}><Rocket size={15} /> Launch ({view.eligible})</button>}
          {cycle.status === "CALIBRATION" && ready.length > 0 && <button className="btn-primary" disabled={busy} onClick={submitAll}><Send size={15} /> Submit {ready.length} calibrated</button>}
        </div>
      </div>

      {!view.appraisals ? (
        <Card><EmptyState title="Calibration is for HR" hint="Open your own or your team's appraisals from the Performance page" /></Card>
      ) : (
        <>
          {dist && (
            <Card title="Score distribution" subtitle={`${dist.scored} of ${total} scored`}
              action={
                <div className="flex gap-1" role="radiogroup" aria-label="Scores">
                  {(["provisional", "final"] as const).map((value) => (
                    <button key={value} role="radio" aria-checked={mode === value} onClick={() => setMode(value)}
                      className={cn("rounded-lg px-3 py-1.5 text-xs font-medium", mode === value ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200")}>
                      {value === "final" ? "Calibrated only" : "Calibrated or manager"}
                    </button>
                  ))}
                </div>
              }>
              <div className="space-y-2">
                {dist.slabs.map((s) => {
                  const share = dist.scored ? Math.round((s.count / dist.scored) * 100) : 0;
                  const pct = cycle.slabs.find((x) => x.label === s.label)?.incrementPercent;
                  return (
                    <div key={s.label} className="grid grid-cols-[minmax(120px,200px)_1fr_80px] items-center gap-3 text-sm">
                      <div><p className="font-medium text-slate-700">{s.label}</p><p className="text-[11px] text-slate-400">{s.min}-{s.max} · rating {s.rating}{pct != null ? ` · ${pct}%` : ""}</p></div>
                      <div className="h-3 rounded-full bg-slate-100"><div className="h-3 rounded-full bg-brand-600" style={{ width: `${share}%` }} /></div>
                      <p className="text-right text-slate-600">{s.count} <span className="text-xs text-slate-400">({share}%)</span></p>
                    </div>
                  );
                })}
                {dist.unscored > 0 && <p className="text-xs text-slate-500">{dist.unscored} not scored yet</p>}
              </div>
            </Card>
          )}

          <Card title="Calibration grid" subtitle="Open an appraisal to set the final score, increment and effective month">
            <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
              <div className="flex flex-wrap gap-1" role="tablist" aria-label="Status">
                {FILTERS.map((f) => (
                  <button key={f.value || "all"} role="tab" aria-selected={filter === f.value} onClick={() => setFilter(f.value)}
                    className={cn("rounded-lg px-3 py-1.5 text-xs font-medium", filter === f.value ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200")}>
                    {f.label}
                  </button>
                ))}
              </div>
              <Field label="Search">
                <div className="relative">
                  <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input className="input pl-8" value={q} placeholder="Name or code" onChange={(e) => setQ(e.target.value)} />
                </div>
              </Field>
            </div>
            {rows.length === 0 ? (
              <EmptyState title="No appraisals here" hint={canLaunch ? "Use Launch to start appraisals for eligible employees" : undefined} />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="text-xs text-slate-500">
                    <tr>
                      <th className="py-2 pr-3">Employee</th><th className="py-2 pr-3">Status</th><th className="py-2 pr-3">Self</th><th className="py-2 pr-3">Manager</th>
                      <th className="py-2 pr-3">Final</th><th className="py-2 pr-3">Slab</th><th className="py-2 pr-3">Increment</th><th className="py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {rows.map((r) => (
                      <tr key={r.id}>
                        <td className="py-2 pr-3">{r.employee.name} <span className="text-xs text-slate-400">{r.employee.employeeCode}</span>
                          <p className="text-xs text-slate-500">{[r.employee.department, r.employee.manager ? `Mgr: ${r.employee.manager}` : null].filter(Boolean).join(" · ") || "-"}</p></td>
                        <td className="py-2 pr-3">
                          <Badge tone={APPRAISAL_TONE[r.status] ?? "slate"}>{r.statusLabel}</Badge>
                          {r.rejectionNote && r.status === "CALIBRATION" && <p className="mt-0.5 max-w-[200px] truncate text-xs text-red-600" title={r.rejectionNote}>Returned: {r.rejectionNote}</p>}
                        </td>
                        <td className="py-2 pr-3">{r.selfScore ?? "-"}</td>
                        <td className="py-2 pr-3">{r.managerScore ?? "-"}</td>
                        <td className="py-2 pr-3">{r.finalScore ?? "-"}{r.scoreOverridden && <span className="ml-1 text-xs text-amber-700" title="Changed at calibration">*</span>}</td>
                        <td className="py-2 pr-3">{r.slab ?? "-"}</td>
                        <td className="py-2 pr-3 whitespace-nowrap">
                          {r.recommendedIncrementPct != null ? <>{r.recommendedIncrementPct}%{r.incrementOverridden && <span className="ml-1 text-xs text-amber-700" title={`Slab: ${r.slabIncrementPct}%`}>*</span>}</> : "-"}
                          {r.effectiveFrom && <p className="text-xs text-slate-500">from {fmtDate(r.effectiveFrom)}</p>}
                          {r.increment && <p className="text-xs text-emerald-700">Proposal {r.increment.status.toLowerCase()}</p>}
                        </td>
                        <td className="py-2 text-right">
                          <Link href={`/performance/${encodeURIComponent(r.id)}`} className={r.status === "CALIBRATION" && cycle.status === "CALIBRATION" ? "btn-primary" : "btn-secondary"}>
                            {r.status === "CALIBRATION" && cycle.status === "CALIBRATION" ? "Calibrate" : "Open"}
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}

      <Modal open={launching} onClose={() => !busy && setLaunching(false)} title={`Launch ${cycle.name}`}>
        <div className="space-y-3 text-sm text-slate-600">
          <p>Creates an appraisal for {view.eligible} active employee{view.eligible === 1 ? "" : "s"} in your scope who joined by {fmtDate(cycle.periodTo)} and do not have one yet. They are notified once the cycle is open.</p>
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" disabled={busy} onClick={() => setLaunching(false)}>Back</button>
            <button className="btn-primary" disabled={busy} onClick={launch}>{busy ? "Launching..." : "Launch"}</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
