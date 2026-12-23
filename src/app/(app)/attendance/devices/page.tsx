"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw, Upload, Wifi, WifiOff } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Spinner, StatCard } from "@/components/ui";
import { currentMonth } from "@/lib/utils";

type Health = "online" | "offline" | "never" | "disabled";

interface DeviceRow {
  id: string;
  label: string;
  code: string;
  deviceType: string;
  direction: string;
  vendor: string | null;
  model: string | null;
  serialNo: string | null;
  ipAddress: string | null;
  heartbeatIntervalMin: number;
  lastHeartbeatAt: string | null;
  lastActivityAt: string | null;
  lastPunchAt: string | null;
  location: string | null;
  status: Health;
  last24h: Record<string, number>;
}

interface LogRow {
  id: string;
  punchedAt: string;
  receivedAt: string;
  direction: string;
  source: string;
  status: string;
  error: string | null;
  importBatch: string | null;
  employeeCode: string | null;
  employeeName: string | null;
  device: { code: string; label: string } | null;
}

interface ExceptionRow { type: string; employee: { id: string; code: string; name: string } | null; date: string; detail: string; count: number }
interface Unmatched { employeeCode: string; count: number; firstAt: string; lastAt: string; devices: string[] }
interface ImportResult {
  importBatch: string;
  summary: Record<string, number>;
  errors: { line: number; error: string }[];
  results: { line: number; employeeCode: string; punchedAt: string; status: string; resent: boolean; error?: string | null }[];
}

const MACHINE_TYPES = ["BIOMETRIC_MACHINE", "RFID_READER", "PIN_TERMINAL"];
const TYPE_LABEL: Record<string, string> = { FACE_KIOSK: "Face kiosk", BIOMETRIC_MACHINE: "Biometric", RFID_READER: "RFID reader", PIN_TERMINAL: "PIN terminal" };
const EXCEPTION_LABEL: Record<string, string> = {
  IN_WITHOUT_OUT: "IN without OUT",
  OUT_WITHOUT_IN: "OUT without IN",
  PUNCH_ON_ABSENT_DAY: "Punch on absent day",
  DUPLICATE: "Duplicate punches",
  PUNCH_ERROR: "Not applied",
};
const LOG_STATUSES = ["", "PROCESSED", "PENDING", "DUPLICATE", "UNMATCHED", "ERROR", "IGNORED"];

const when = (value: string | null) => (value ? new Date(value).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "never");

function healthBadge(status: Health) {
  if (status === "online") return <Badge tone="green">online</Badge>;
  if (status === "offline") return <Badge tone="red">offline</Badge>;
  if (status === "disabled") return <Badge>disabled</Badge>;
  return <Badge tone="amber">never connected</Badge>;
}

function logTone(status: string) {
  if (status === "PROCESSED") return "green" as const;
  if (status === "ERROR" || status === "UNMATCHED") return "red" as const;
  if (status === "DUPLICATE" || status === "PENDING") return "amber" as const;
  return "slate" as const;
}

export default function AttendanceDevicesPage() {
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [logs, setLogs] = useState<LogRow[]>([]);
  const [rows, setRows] = useState<ExceptionRow[]>([]);
  const [summary, setSummary] = useState<Record<string, number>>({});
  const [unmatched, setUnmatched] = useState<Unmatched[]>([]);
  const [month, setMonth] = useState(currentMonth());
  const [logDevice, setLogDevice] = useState("");
  const [logStatus, setLogStatus] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [importDevice, setImportDevice] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [importing, setImporting] = useState(false);
  const [imported, setImported] = useState<ImportResult | null>(null);

  const loadDevices = useCallback(async () => {
    const data = await api<{ devices: DeviceRow[] }>("/api/devices/health");
    setDevices(data.devices);
  }, []);

  const loadLogs = useCallback(async () => {
    const qs = new URLSearchParams({ limit: "100" });
    if (logDevice) qs.set("deviceId", logDevice);
    if (logStatus) qs.set("status", logStatus);
    const data = await api<{ logs: LogRow[] }>(`/api/devices/punches?${qs}`);
    setLogs(data.logs);
  }, [logDevice, logStatus]);

  const loadExceptions = useCallback(async () => {
    const data = await api<{ rows: ExceptionRow[]; summary: Record<string, number>; unmatched: Unmatched[] }>(`/api/devices/exceptions?month=${month}`);
    setRows(data.rows);
    setSummary(data.summary);
    setUnmatched(data.unmatched);
  }, [month]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      await Promise.all([loadDevices(), loadLogs(), loadExceptions()]);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load devices");
    }
    setLoading(false);
  }, [loadDevices, loadLogs, loadExceptions]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const machines = useMemo(() => devices.filter((d) => MACHINE_TYPES.includes(d.deviceType)), [devices]);
  const counts = useMemo(() => ({
    online: devices.filter((d) => d.status === "online").length,
    offline: devices.filter((d) => d.status === "offline").length,
    never: devices.filter((d) => d.status === "never").length,
  }), [devices]);

  async function runImport() {
    if (!importDevice || !file) return;
    if (file.size > 2_000_000) {
      setError("The file is larger than 2 MB; split it by date");
      return;
    }
    setImporting(true);
    setError(null);
    setImported(null);
    try {
      const csv = await file.text();
      const result = await post<ImportResult>("/api/devices/punches/import", { deviceId: importDevice, csv, fileName: file.name });
      setImported(result);
      await Promise.all([loadLogs(), loadExceptions(), loadDevices()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Import failed");
    }
    setImporting(false);
  }

  if (loading && devices.length === 0 && !error) return <Spinner label="Loading attendance devices…" />;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Attendance devices</h1>
          <p className="text-sm text-slate-500">Machines, kiosks, raw punch logs and missing-punch exceptions</p>
        </div>
        <button className="btn-secondary" onClick={() => void loadAll()} disabled={loading}>
          <RefreshCw size={14} /> Refresh
        </button>
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Devices" value={devices.length} />
        <StatCard label="Online" value={counts.online} tone="green" />
        <StatCard label="Offline" value={counts.offline} tone="red" />
        <StatCard label="Never connected" value={counts.never} tone="amber" />
      </div>

      <Card title="Devices" subtitle="Offline = no heartbeat or punch for twice the heartbeat interval. Register and edit devices in Settings.">
        {devices.length === 0 ? (
          <EmptyState title="No devices registered" hint="Register a kiosk or machine in Settings → Attendance devices." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px]">
              <thead className="border-b border-slate-100">
                <tr>
                  <th className="th">Device</th>
                  <th className="th">Type / direction</th>
                  <th className="th">Vendor / model</th>
                  <th className="th">Location</th>
                  <th className="th">Status</th>
                  <th className="th">Last heartbeat</th>
                  <th className="th">Last 24 h</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {devices.map((d) => (
                  <tr key={d.id}>
                    <td className="td">
                      <p className="font-medium">{d.label}</p>
                      <p className="font-mono text-xs text-slate-400">{d.code}{d.serialNo ? ` · S/N ${d.serialNo}` : ""}</p>
                    </td>
                    <td className="td">
                      {TYPE_LABEL[d.deviceType] ?? d.deviceType} <Badge tone="blue">{d.direction}</Badge>
                    </td>
                    <td className="td text-xs text-slate-500">
                      {[d.vendor, d.model].filter(Boolean).join(" · ") || "—"}
                      {d.ipAddress && <span className="block font-mono">{d.ipAddress}</span>}
                    </td>
                    <td className="td text-xs">{d.location ?? "—"}</td>
                    <td className="td">
                      <span className="inline-flex items-center gap-1">
                        {d.status === "online" ? <Wifi size={14} className="text-emerald-600" aria-hidden /> : <WifiOff size={14} className="text-slate-400" aria-hidden />}
                        {healthBadge(d.status)}
                      </span>
                      <span className="block text-[11px] text-slate-400">every {d.heartbeatIntervalMin} min</span>
                    </td>
                    <td className="td text-xs text-slate-500">
                      {when(d.lastHeartbeatAt)}
                      <span className="block text-[11px] text-slate-400">last activity {when(d.lastActivityAt)}</span>
                    </td>
                    <td className="td text-xs text-slate-500">
                      {Object.keys(d.last24h).length === 0 ? "—" : Object.entries(d.last24h).map(([k, v]) => `${v} ${k.toLowerCase()}`).join(", ")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Import a machine export (CSV)" subtitle="Columns: employee code, date-time, optional direction (IN/OUT). Times without an offset are company local time.">
        {machines.length === 0 ? (
          <EmptyState title="No attendance machine registered" hint="Set a device's type to biometric machine, RFID reader or PIN terminal first." />
        ) : (
          <div className="grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end">
            <Field label="Device the file came from">
              <select className="input" value={importDevice} onChange={(e) => setImportDevice(e.target.value)}>
                <option value="">Choose a machine</option>
                {machines.map((d) => (
                  <option key={d.id} value={d.id}>{d.label} ({d.code})</option>
                ))}
              </select>
            </Field>
            <Field label="CSV file" hint="At most 2 MB; re-importing the same file stores nothing twice">
              <input type="file" accept=".csv,text/csv,text/plain" className="input" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            </Field>
            <button className="btn-primary" disabled={!importDevice || !file || importing} onClick={() => void runImport()}>
              <Upload size={15} /> {importing ? "Importing…" : "Import"}
            </button>
          </div>
        )}
        {imported && (
          <div className="mt-4 space-y-2 text-sm" aria-live="polite">
            <p className="rounded-lg bg-emerald-50 px-3 py-2 text-emerald-800">
              Batch <span className="font-mono">{imported.importBatch}</span>: {imported.summary.stored ?? 0} stored, {imported.summary.processed ?? 0} applied,{" "}
              {imported.summary.duplicate ?? 0} duplicates, {imported.summary.unmatched ?? 0} unmatched, {imported.summary.error ?? 0} not applied,{" "}
              {imported.summary.resent ?? 0} already imported, {imported.summary.invalid ?? 0} invalid lines.
            </p>
            {imported.errors.length > 0 && (
              <ul className="max-h-40 overflow-y-auto rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">
                {imported.errors.map((e) => <li key={e.line}>Line {e.line}: {e.error}</li>)}
              </ul>
            )}
            {imported.results.filter((r) => !r.resent).length > 0 && (
              <ul className="max-h-40 overflow-y-auto rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
                {imported.results.filter((r) => !r.resent).map((r) => (
                  <li key={`${r.line}-${r.punchedAt}`}>Line {r.line}: {r.employeeCode} — {r.status}{r.error ? `: ${r.error}` : ""}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Card>

      <Card
        title={`Punch exceptions — ${month}`}
        subtitle="Missing and repeated punches to review before payroll"
        action={<input type="month" aria-label="Exceptions month" className="input w-40" value={month} onChange={(e) => setMonth(e.target.value)} />}
      >
        <div className="mb-3 flex flex-wrap gap-2">
          {Object.entries(EXCEPTION_LABEL).map(([key, label]) => (
            <Badge key={key} tone={summary[key] ? "amber" : "slate"}>{label}: {summary[key] ?? 0}</Badge>
          ))}
          <Badge tone={summary.UNMATCHED_CODES ? "red" : "slate"}>Unknown codes: {summary.UNMATCHED_CODES ?? 0}</Badge>
        </div>
        {rows.length === 0 ? (
          <EmptyState title="No exceptions this month" />
        ) : (
          <div className="max-h-96 overflow-auto">
            <table className="w-full min-w-[640px]">
              <thead className="sticky top-0 border-b border-slate-100 bg-white">
                <tr>
                  <th className="th">Date</th>
                  <th className="th">Employee</th>
                  <th className="th">Exception</th>
                  <th className="th">Detail</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {rows.map((r, i) => (
                  <tr key={`${r.type}-${r.employee?.id}-${r.date}-${i}`}>
                    <td className="td whitespace-nowrap">{r.date}</td>
                    <td className="td">{r.employee ? <>{r.employee.name} <span className="text-xs text-slate-400">{r.employee.code}</span></> : "—"}</td>
                    <td className="td"><Badge tone={r.type === "DUPLICATE" ? "slate" : "amber"}>{EXCEPTION_LABEL[r.type] ?? r.type}</Badge></td>
                    <td className="td text-xs text-slate-500">
                      {r.detail}
                      {r.employee && r.type !== "DUPLICATE" && (
                        <a className="ml-2 text-brand-600 underline" href={`/attendance/corrections?employeeId=${r.employee.id}&date=${r.date}`}>Correct</a>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Unknown employee codes" subtitle="Machine punches whose code matches no employee. Fix the code on the machine or in the employee record.">
        {unmatched.length === 0 ? (
          <EmptyState title="Every punched code matches an employee" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px]">
              <thead className="border-b border-slate-100">
                <tr>
                  <th className="th">Code</th>
                  <th className="th">Punches</th>
                  <th className="th">First / last</th>
                  <th className="th">Devices</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {unmatched.map((u) => (
                  <tr key={u.employeeCode}>
                    <td className="td font-mono">{u.employeeCode}</td>
                    <td className="td">{u.count}</td>
                    <td className="td text-xs text-slate-500">{when(u.firstAt)} → {when(u.lastAt)}</td>
                    <td className="td text-xs">{u.devices.join(", ") || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card
        title="Recent punch logs"
        subtitle="Raw punches as received. Logs are never edited or deleted."
        action={
          <div className="flex flex-wrap gap-2">
            <select aria-label="Filter by device" className="input w-40" value={logDevice} onChange={(e) => setLogDevice(e.target.value)}>
              <option value="">All devices</option>
              {devices.map((d) => <option key={d.id} value={d.id}>{d.code}</option>)}
            </select>
            <select aria-label="Filter by status" className="input w-36" value={logStatus} onChange={(e) => setLogStatus(e.target.value)}>
              {LOG_STATUSES.map((s) => <option key={s} value={s}>{s || "All statuses"}</option>)}
            </select>
          </div>
        }
      >
        {logs.length === 0 ? (
          <EmptyState title="No punches yet" />
        ) : (
          <div className="max-h-[28rem] overflow-auto">
            <table className="w-full min-w-[720px]">
              <thead className="sticky top-0 border-b border-slate-100 bg-white">
                <tr>
                  <th className="th">Punched at</th>
                  <th className="th">Employee</th>
                  <th className="th">Direction</th>
                  <th className="th">Device / source</th>
                  <th className="th">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {logs.map((l) => (
                  <tr key={l.id}>
                    <td className="td whitespace-nowrap text-xs">{when(l.punchedAt)}</td>
                    <td className="td">
                      {l.employeeName ?? <span className="text-slate-400">unknown</span>} <span className="font-mono text-xs text-slate-400">{l.employeeCode ?? ""}</span>
                    </td>
                    <td className="td">{l.direction}</td>
                    <td className="td text-xs">{l.device?.code ?? "app"} · {l.source}{l.importBatch ? ` · ${l.importBatch}` : ""}</td>
                    <td className="td">
                      <Badge tone={logTone(l.status)}>{l.status}</Badge>
                      {l.error && <span className="block text-[11px] text-red-600">{l.error}</span>}
                    </td>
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
