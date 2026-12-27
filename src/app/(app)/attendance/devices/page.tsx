"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { RefreshCw, Settings, Upload, Wifi, WifiOff } from "lucide-react";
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
  /** Applied punches of the last 24 h by direction (check-ins / check-outs). */
  recorded24h?: { IN: number; OUT: number };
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
const TYPE_LABEL: Record<string, string> = { FACE_KIOSK: "Face phone / kiosk", BIOMETRIC_MACHINE: "Biometric machine", RFID_READER: "RFID reader", PIN_TERMINAL: "PIN terminal" };
const SETTINGS_DEVICES = "/settings?section=devices";

function directionBadge(direction: string) {
  if (direction === "IN") return <Badge tone="green">check-in only</Badge>;
  if (direction === "OUT") return <Badge tone="red">check-out only</Badge>;
  return <Badge tone="blue">in &amp; out</Badge>;
}

/** "4 in · 3 out", then anything that was not applied (duplicates, errors, …). */
function last24hText(d: DeviceRow) {
  const parts: string[] = [];
  if (d.recorded24h && (d.recorded24h.IN || d.recorded24h.OUT)) parts.push(`${d.recorded24h.IN} in · ${d.recorded24h.OUT} out`);
  else if (d.last24h.PROCESSED) parts.push(`${d.last24h.PROCESSED} applied`);
  for (const [status, n] of Object.entries(d.last24h)) if (status !== "PROCESSED") parts.push(`${n} ${status.toLowerCase()}`);
  return parts.join(", ") || "—";
}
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
  const [truncated, setTruncated] = useState(false);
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
    const data = await api<{ rows: ExceptionRow[]; summary: Record<string, number>; unmatched: Unmatched[]; truncated?: boolean }>(`/api/devices/exceptions?month=${month}`);
    setRows(data.rows);
    setTruncated(!!data.truncated);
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
  // Machine-only tools (CSV import, unknown codes) stay hidden for a face-phone-only setup.
  const showUnknownCodes = machines.length > 0 || unmatched.length > 0;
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
          <p className="text-sm text-slate-500">Is every check-in / check-out phone working, and which punches need fixing before payroll</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link className="btn-secondary" href={SETTINGS_DEVICES}>
            <Settings size={14} /> Register or edit devices
          </Link>
          <button className="btn-secondary" onClick={() => void loadAll()} disabled={loading}>
            <RefreshCw size={14} /> Refresh
          </button>
        </div>
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <StatCard label="Devices" value={devices.length} />
        <StatCard label="Online" value={counts.online} tone="green" />
        <StatCard label="Offline" value={counts.offline} tone="red" />
        <StatCard label="Never connected" value={counts.never} tone="amber" />
      </div>

      <Card
        title="Devices"
        subtitle="Online = the device checked in within twice its heartbeat interval. A face phone stays online while /clock is open on it; it goes offline when the phone is off, /clock is closed or there is no internet."
      >
        {devices.length === 0 ? (
          <div className="py-8 text-center">
            <p className="text-sm font-medium text-slate-600">No devices registered</p>
            <p className="mx-auto mt-1 max-w-lg text-xs text-slate-400">
              Register one phone with direction &quot;IN only&quot; (check-in) and one with &quot;OUT only&quot; (check-out). Then open /clock on each phone and paste its device key.
            </p>
            <Link className="btn-primary mt-3 inline-flex" href={SETTINGS_DEVICES}>Register a device</Link>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px]">
              <thead className="border-b border-slate-100">
                <tr>
                  <th className="th">Device</th>
                  <th className="th">Records</th>
                  <th className="th">Location</th>
                  <th className="th">Status</th>
                  <th className="th">Last seen</th>
                  <th className="th">Last 24 h</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {devices.map((d) => (
                  <tr key={d.id}>
                    <td className="td">
                      <p className="font-medium">{d.label}</p>
                      <p className="font-mono text-xs text-slate-400">{d.code}{d.serialNo ? ` · S/N ${d.serialNo}` : ""}</p>
                      <p className="text-[11px] text-slate-400">
                        {TYPE_LABEL[d.deviceType] ?? d.deviceType}
                        {[d.vendor, d.model].filter(Boolean).length > 0 && ` · ${[d.vendor, d.model].filter(Boolean).join(" ")}`}
                        {d.ipAddress && <span className="font-mono"> · {d.ipAddress}</span>}
                      </p>
                    </td>
                    <td className="td">{directionBadge(d.direction)}</td>
                    <td className="td text-xs">{d.location ?? "—"}</td>
                    <td className="td">
                      <span className="inline-flex items-center gap-1">
                        {d.status === "online" ? <Wifi size={14} className="text-emerald-600" aria-hidden /> : <WifiOff size={14} className="text-slate-400" aria-hidden />}
                        {healthBadge(d.status)}
                      </span>
                      <span className="block text-[11px] text-slate-400">every {d.heartbeatIntervalMin} min</span>
                    </td>
                    <td className="td text-xs text-slate-500">
                      {when(d.lastActivityAt)}
                      {d.lastPunchAt && <span className="block text-[11px] text-slate-400">last punch {when(d.lastPunchAt)}</span>}
                      {d.status === "never" && d.deviceType === "FACE_KIOSK" && (
                        <span className="block text-[11px] text-amber-700">Open /clock on the phone and paste its key</span>
                      )}
                    </td>
                    <td className="td text-xs text-slate-500">{last24hText(d)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {machines.length > 0 && (
        <Card title="Import a machine export (CSV)" subtitle="Columns: employee code, date-time, optional direction (IN/OUT). Times without an offset are company local time.">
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
      )}

      <Card
        title={`Punch exceptions — ${month}`}
        subtitle="Check-ins with no check-out (forgot the OUT phone), check-outs with no check-in, and repeated scans. Fix them before payroll."
        action={<input type="month" aria-label="Exceptions month" className="input w-40" value={month} onChange={(e) => setMonth(e.target.value)} />}
      >
        <div className="mb-3 flex flex-wrap gap-2">
          {Object.entries(EXCEPTION_LABEL).map(([key, label]) => (
            <Badge key={key} tone={summary[key] ? "amber" : "slate"}>{label}: {summary[key] ?? 0}</Badge>
          ))}
          {showUnknownCodes && <Badge tone={summary.UNMATCHED_CODES ? "red" : "slate"}>Unknown codes: {summary.UNMATCHED_CODES ?? 0}</Badge>}
        </div>
        {truncated && <p className="mb-2 text-xs text-amber-700">Showing the first {rows.length} exceptions; fix these and refresh to see the rest.</p>}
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

      {showUnknownCodes && (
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
      )}

      <Card
        title="Recent punch logs"
        subtitle="Every scan and punch as received, newest first. Logs are never edited or deleted."
        action={
          <div className="flex flex-wrap gap-2">
            <select aria-label="Filter by device" className="input w-40" value={logDevice} onChange={(e) => setLogDevice(e.target.value)}>
              <option value="">All devices</option>
              {devices.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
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
                    <td className="td">{l.direction === "IN" ? "Check-in" : l.direction === "OUT" ? "Check-out" : l.direction}</td>
                    <td className="td text-xs">{l.device?.label ?? "employee app"} · {l.source}{l.importBatch ? ` · ${l.importBatch}` : ""}</td>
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
