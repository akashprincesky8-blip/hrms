"use client";

/**
 * Attendance-terminal access (Settings → Attendance terminal).
 *
 * HR issues an employee code + PIN to workers who have no smartphone, sees who
 * is still waiting, and confirms forgotten-PIN slips at the desk. PINs are shown
 * exactly once and are never readable afterwards.
 */
import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, KeyRound, RefreshCw, Search, ShieldOff, Smartphone } from "lucide-react";
import { api, del, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Spinner } from "@/components/ui";

interface Row {
  employeeId: string;
  employeeCode: string;
  name: string;
  department: string | null;
  hasLogin: boolean;
  hasPin: boolean;
  pinSetAt: string | null;
  lastUsedAt: string | null;
}

interface Payload {
  rows: Row[];
  summary: { total: number; withPin: number; withoutLogin: number };
}

export default function TerminalPinsPanel({ canManage }: { canManage: boolean }) {
  const [data, setData] = useState<Payload | null>(null);
  const [q, setQ] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState("");
  const [issued, setIssued] = useState<{ code: string; name: string; pin: string } | null>(null);
    const [slip, setSlip] = useState("");
  const [slipDone, setSlipDone] = useState("");

  const load = useCallback(async () => {
    try {
      setData(await api<Payload>(`/api/users/pins?q=${encodeURIComponent(q)}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load terminal access");
    }
  }, [q]);

  useEffect(() => {
    void load();
  }, [load]);

  async function issue(row: Row, pin?: string) {
    setBusy(row.employeeCode);
    setError(null);
    setMsg(null);
    try {
      const result = await post<{ employee: { code: string; name: string }; pin: string }>("/api/users/pins", {
        employeeCode: row.employeeCode,
        ...(pin ? { pin } : {}),
      });
      setIssued({ code: result.employee.code, name: result.employee.name, pin: result.pin });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not issue a PIN");
    }
    setBusy("");
  }

  async function revoke(row: Row) {
    if (!window.confirm(`Remove terminal access for ${row.name}? Any session open on the terminal ends immediately.`)) return;
    setBusy(row.employeeCode);
    try {
      await del(`/api/users/pins?employeeCode=${encodeURIComponent(row.employeeCode)}`);
      setMsg(`Terminal access removed for ${row.name}.`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not remove the PIN");
    }
    setBusy("");
  }

  async function confirmSlip() {
    setError(null);
    setSlipDone("");
    try {
      const token = slip.trim().toUpperCase();
      const preview = await post<{ employee: { code: string; name: string } }>("/api/attendance/sheet", { action: "preview", token });
      if (!window.confirm(`This slip belongs to ${preview.employee.name} (${preview.employee.code}). Check their ID card — confirm the PIN reset?`)) return;
      const result = await post<{ next?: string }>("/api/attendance/sheet", { action: "confirm", token });
      setSlipDone(result.next ?? "Slip confirmed. The employee can set a new PIN now.");
      setSlip("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not confirm the slip");
    }
  }

  if (!data) return error ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p> : <Spinner />;

  return (
    <div className="space-y-5">
      {msg && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{msg}</p>}
      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

      <Card
        title="Who can punch on the shared terminal"
        subtitle="Employees without a smartphone punch with an employee code and PIN instead of an email and password."
        action={
          <button className="btn-secondary" onClick={() => void load()}>
            <RefreshCw size={14} /> Refresh
          </button>
        }
      >
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <div className="relative flex-1">
            <Search size={15} className="pointer-events-none absolute left-2 top-2.5 text-slate-400" />
            <input className="input pl-8" aria-label="Search employees by code or name" placeholder="Search code or name" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <Badge tone="green">{data.summary.withPin} with PIN</Badge>
          <Badge tone="amber">{data.summary.total - data.summary.withPin} waiting</Badge>
          {data.summary.withoutLogin > 0 && <Badge tone="red">{data.summary.withoutLogin} without a login</Badge>}
        </div>

        {issued && (
          <div className="mb-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            <p className="font-semibold">PIN for {issued.name} ({issued.code}) — shown once</p>
            <p className="mt-1 font-mono text-2xl tracking-[0.3em]">{issued.pin}</p>
            <p className="mt-1 text-xs">Hand it over in person or print a slip. It cannot be read again — reset it if it is lost.</p>
            <button className="btn-secondary mt-2" onClick={() => setIssued(null)}>Done</button>
          </div>
        )}

        {data.rows.length === 0 ? (
          <EmptyState title="No employees found" hint="Clear the search to see everyone." />
        ) : (
          <div className="max-h-[28rem] overflow-y-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-white text-left text-xs uppercase text-slate-400">
                <tr>
                  <th className="py-2">Employee</th>
                  <th className="py-2">Login</th>
                  <th className="py-2">Terminal PIN</th>
                  <th className="py-2" title="Last password or terminal sign-in of this account">Last sign-in</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row) => (
                  <tr key={row.employeeId} className="border-t border-slate-100">
                    <td className="py-2">
                      <p className="font-medium text-slate-700">{row.name}</p>
                      <p className="text-xs text-slate-400">{row.employeeCode}{row.department ? ` · ${row.department}` : ""}</p>
                    </td>
                    <td className="py-2">
                      {row.hasLogin ? <Badge tone="green">yes</Badge> : <Badge tone="red">none</Badge>}
                    </td>
                    <td className="py-2">
                      {row.hasPin ? (
                        <span className="text-xs text-slate-600">
                          set {row.pinSetAt ? new Date(row.pinSetAt).toLocaleDateString() : ""}
                        </span>
                      ) : (
                        <Badge tone="amber">not issued</Badge>
                      )}
                    </td>
                    <td className="py-2 text-xs text-slate-500">{row.lastUsedAt ? new Date(row.lastUsedAt).toLocaleString() : "—"}</td>
                    <td className="py-2">
                      <div className="flex justify-end gap-1">
                        {canManage && row.hasLogin && (
                          <button
                            className="btn-secondary"
                            disabled={busy === row.employeeCode}
                            onClick={() => {
                              const pin = window.prompt("New 6–8 digit PIN, or leave blank to generate one:");
                              if (pin === null) return; // Cancel
                              void issue(row, pin || undefined);
                            }}
                          >
                            <KeyRound size={14} /> {row.hasPin ? "Reset" : "Issue PIN"}
                          </button>
                        )}
                        {canManage && row.hasPin && (
                          <button className="rounded p-1 text-red-400 hover:bg-red-50" aria-label={`Remove PIN of ${row.name}`} onClick={() => void revoke(row)}>
                            <ShieldOff size={15} />
                          </button>
                        )}
                        {!row.hasLogin && <a className="text-xs text-brand-600 underline" href="/employees">needs a login — create it in Employees</a>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <p className="mt-2 text-xs text-slate-500">
          New PINs have 6 to 8 digits. PINs issued earlier with 4 digits keep working until they are reset; reset them to move those workers to a 6-digit PIN.
        </p>
        {!canManage && <p className="mt-2 text-xs text-slate-500">Only Admin or HR can issue or reset a PIN.</p>}
      </Card>

      <Card title="Forgot-PIN slip" subtitle="A worker shows the slip token from the terminal; you confirm it here and they set a new PIN themselves.">
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Slip token">
            <input className="input font-mono uppercase tracking-widest" aria-label="Slip token" value={slip} onChange={(e) => setSlip(e.target.value.toUpperCase())} placeholder="ABCD2345" />
          </Field>
          <button className="btn-primary" disabled={slip.trim().length < 6} onClick={() => void confirmSlip()}>
            <CheckCircle2 size={15} /> Confirm slip
          </button>
        </div>
        {slipDone && <p className="mt-2 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{slipDone}</p>}
        <p className="mt-2 flex items-center gap-1 text-[11px] text-slate-400">
          <Smartphone size={12} /> Confirming a slip never shows the worker&apos;s PIN — it only allows them to choose a new one within 15 minutes.
        </p>
      </Card>
    </div>
  );
}
