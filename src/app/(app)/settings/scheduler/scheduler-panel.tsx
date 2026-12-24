"use client";

import { useCallback, useEffect, useState } from "react";
import { Play, RefreshCw } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Spinner } from "@/components/ui";
import { fmtInstantDate, fmtTime } from "@/lib/utils";

type Status = "RUNNING" | "SUCCESS" | "FAILED" | "SKIPPED";
interface Run {
  id: string; job: string; status: Status; triggeredBy: string; startedAt: string; finishedAt: string | null;
  durationMs: number | null; result: Record<string, number | string | boolean> | null; error: string | null;
}
interface Job { name: string; label: string; perCompany: boolean; timeoutMinutes: number; canRun: boolean; lastRun: Run | null; lastSuccessAt: string | null }
interface Data { jobs: Job[]; runs: Run[]; pagination: { page: number; pageSize: number; total: number; totalPages: number } }

const TONE: Record<Status, "green" | "red" | "amber" | "blue"> = { SUCCESS: "green", FAILED: "red", SKIPPED: "amber", RUNNING: "blue" };
const when = (iso: string | null) => (iso ? `${fmtInstantDate(iso)} ${fmtTime(iso)}` : "-");
const duration = (ms: number | null) => (ms == null ? "-" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const counts = (result: Run["result"]) => (result ? Object.entries(result).map(([k, v]) => `${k}: ${String(v)}`).join(", ") : "");

/** Jobs, their latest run here, recent runs and "Run now" (scheduler.manage). */
export default function SchedulerPanel() {
  const [data, setData] = useState<Data | null>(null);
  const [page, setPage] = useState(1);
  const [job, setJob] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ page: String(page), pageSize: "20", ...(job ? { job } : {}) });
      setData(await api<Data>(`/api/scheduler?${qs}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [page, job]);
  useEffect(() => { void load(); }, [load]);

  async function runNow(target: Job) {
    setBusy(target.name); setMessage(null); setError(null);
    try {
      const res = await post<{ status: Status; error: string | null; run: Run | null }>("/api/scheduler", { job: target.name });
      if (res.status === "SUCCESS") setMessage(`${target.label}: done${res.run?.result ? ` (${counts(res.run.result)})` : ""}.`);
      else if (res.status === "SKIPPED") setMessage(`${target.label} is already running; this run was skipped.`);
      else setError(`${target.label} failed: ${res.error ?? "unknown error"}`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Run failed");
    } finally {
      setBusy(null);
    }
  }

  if (!data) return error ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p> : <Spinner />;

  return (
    <div className="space-y-5">
      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{message}</p>}

      <Card title="Jobs" action={<button type="button" className="btn-secondary" onClick={() => void load()}><RefreshCw size={14} /> Refresh</button>}>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-100 text-left text-xs uppercase text-slate-500">
                <th className="py-2 pr-3">Job</th><th className="py-2 pr-3">Last run</th><th className="py-2 pr-3">Status</th>
                <th className="py-2 pr-3">Result</th><th className="py-2 pr-3">Last success</th><th className="py-2" />
              </tr>
            </thead>
            <tbody>
              {data.jobs.map((j) => (
                <tr key={j.name} className="border-b border-slate-50 align-top">
                  <td className="py-2 pr-3">
                    <p className="font-medium text-slate-800">{j.label}</p>
                    <p className="font-mono text-[11px] text-slate-400">{j.name} - times out after {j.timeoutMinutes} min</p>
                  </td>
                  <td className="py-2 pr-3 text-slate-600">{when(j.lastRun?.startedAt ?? null)}{j.lastRun && <span className="block text-[11px] text-slate-400">{j.lastRun.triggeredBy.toLowerCase()}</span>}</td>
                  <td className="py-2 pr-3">{j.lastRun ? <Badge tone={TONE[j.lastRun.status]}>{j.lastRun.status.toLowerCase()}</Badge> : <Badge>never run</Badge>}</td>
                  <td className="py-2 pr-3 text-xs text-slate-500">{j.lastRun?.error ? <span className="text-red-700">{j.lastRun.error}</span> : counts(j.lastRun?.result ?? null)}</td>
                  <td className="py-2 pr-3 text-slate-600">{when(j.lastSuccessAt)}</td>
                  <td className="py-2 text-right">
                    {j.canRun ? (
                      <button type="button" className="btn-primary" disabled={busy !== null} onClick={() => void runNow(j)}>
                        <Play size={14} /> {busy === j.name ? "Running..." : "Run now"}
                      </button>
                    ) : <span className="text-xs text-slate-400">platform job</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card
        title="Recent runs"
        subtitle="This company only, newest first. Counts only; no personal details are stored."
        action={
          <select className="input w-auto" value={job} onChange={(e) => { setJob(e.target.value); setPage(1); }} aria-label="Filter by job">
            <option value="">All jobs</option>
            {data.jobs.map((j) => <option key={j.name} value={j.name}>{j.label}</option>)}
          </select>
        }
      >
        {data.runs.length === 0 ? <EmptyState title="No runs yet" hint="Runs appear once the cron endpoint is called or a job is run here." /> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-100 text-left text-xs uppercase text-slate-500">
                  <th className="py-2 pr-3">Started</th><th className="py-2 pr-3">Job</th><th className="py-2 pr-3">Trigger</th>
                  <th className="py-2 pr-3">Status</th><th className="py-2 pr-3">Duration</th><th className="py-2">Result</th>
                </tr>
              </thead>
              <tbody>
                {data.runs.map((r) => (
                  <tr key={r.id} className="border-b border-slate-50 align-top">
                    <td className="py-2 pr-3 text-slate-600">{when(r.startedAt)}</td>
                    <td className="py-2 pr-3">{data.jobs.find((j) => j.name === r.job)?.label ?? r.job}</td>
                    <td className="py-2 pr-3 text-xs text-slate-500">{r.triggeredBy.toLowerCase()}</td>
                    <td className="py-2 pr-3"><Badge tone={TONE[r.status]}>{r.status.toLowerCase()}</Badge></td>
                    <td className="py-2 pr-3 text-slate-600">{duration(r.durationMs)}</td>
                    <td className="py-2 text-xs text-slate-500">{r.error ? <span className="text-red-700">{r.error}</span> : counts(r.result)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data.pagination.totalPages > 1 && (
          <div className="mt-3 flex items-center justify-end gap-2 text-sm">
            <button type="button" className="btn-secondary" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</button>
            <span className="text-slate-500">Page {data.pagination.page} of {data.pagination.totalPages}</span>
            <button type="button" className="btn-secondary" disabled={page >= data.pagination.totalPages} onClick={() => setPage((p) => p + 1)}>Next</button>
          </div>
        )}
      </Card>
    </div>
  );
}
