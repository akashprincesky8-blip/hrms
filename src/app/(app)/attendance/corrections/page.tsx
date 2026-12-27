"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { History, Save, Search } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Spinner, statusTone } from "@/components/ui";
import { currentMonth, todayISO } from "@/lib/utils";

interface Option { id: string; employeeCode: string; firstName: string; lastName: string }
interface Snapshot {
  checkInAt: string | null;
  checkOutAt: string | null;
  status: string;
  lateMinutes: number;
  workedMinutes: number;
  otMinutes: number;
}
interface PendingRegularization { id: string; checkInAt: string; checkOutAt: string; reason: string }
interface Current extends Snapshot { id: string; shift: { name: string; startTime: string; endTime: string } | null }
interface Correction {
  id: string;
  date: string;
  createdAt: string;
  reason: string;
  before: Snapshot | null;
  after: Snapshot;
  employee: { id: string; code: string; name: string } | null;
  correctedBy: string;
}

const STATUSES = ["PRESENT", "LATE", "HALF_DAY", "ABSENT", "WEEK_OFF", "HOLIDAY"];

function clock(iso: string | null | undefined, timeZone: string) {
  if (!iso) return "";
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(iso));
}

function describe(s: Snapshot | null, timeZone: string) {
  if (!s) return "no record";
  const inAt = clock(s.checkInAt, timeZone) || "—";
  const outAt = clock(s.checkOutAt, timeZone) || "—";
  return `${inAt} → ${outAt} · ${s.status} · ${s.workedMinutes}m worked${s.lateMinutes ? ` · ${s.lateMinutes}m late` : ""}${s.otMinutes ? ` · ${s.otMinutes}m OT` : ""}`;
}

export default function AttendanceCorrectionsPage() {
  const [options, setOptions] = useState<Option[]>([]);
  const [query, setQuery] = useState("");
  const [employeeId, setEmployeeId] = useState("");
  const [date, setDate] = useState(todayISO());
  const [timezone, setTimezone] = useState("Asia/Kolkata");
  const [current, setCurrent] = useState<Current | null | undefined>(undefined);
  const [suspension, setSuspension] = useState<{ caseNo: string } | null>(null);
  // Why the day cannot be changed (locked attendance or payroll month), and a regularization still pending for it.
  const [locked, setLocked] = useState<string | null>(null);
  const [pendingReg, setPendingReg] = useState<PendingRegularization | null>(null);
  const [dayHistory, setDayHistory] = useState<Correction[]>([]);
  const [history, setHistory] = useState<Correction[]>([]);
  const [month, setMonth] = useState(currentMonth());
  const [form, setForm] = useState({ checkIn: "", checkOut: "", status: "", reason: "" });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    // Deep link from the exceptions report: ?employeeId=…&date=…
    const params = new URLSearchParams(window.location.search);
    const e = params.get("employeeId");
    const d = params.get("date");
    if (e) setEmployeeId(e);
    if (d && /^\d{4}-\d{2}-\d{2}$/.test(d)) setDate(d);
    // Only the people this user may correct (attendance.correct scope + plants).
    api<{ employees: Option[] }>("/api/employees?view=options&for=attendance.correct")
      .then((data) => setOptions(data.employees))
      .catch((err) => setError(err instanceof Error ? err.message : "Failed to load employees"))
      .finally(() => setLoading(false));
  }, []);

  const loadHistory = useCallback(async () => {
    try {
      const data = await api<{ corrections: Correction[]; timezone: string }>(`/api/attendance/corrections?month=${month}`);
      setHistory(data.corrections);
      setTimezone(data.timezone);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load corrections");
    }
  }, [month]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const loadDay = useCallback(async () => {
    if (!employeeId || !date) return;
    setError(null);
    try {
      const data = await api<{ current: Current | null; corrections: Correction[]; timezone: string; suspension?: { caseNo: string } | null; locked?: string | null; pendingRegularization?: PendingRegularization | null }>(
        `/api/attendance/corrections?employeeId=${encodeURIComponent(employeeId)}&date=${date}`,
      );
      setTimezone(data.timezone);
      setCurrent(data.current);
      setSuspension(data.suspension ?? null);
      setLocked(data.locked ?? null);
      setPendingReg(data.pendingRegularization ?? null);
      setDayHistory(data.corrections);
      setForm({ checkIn: clock(data.current?.checkInAt, data.timezone), checkOut: clock(data.current?.checkOutAt, data.timezone), status: "", reason: "" });
    } catch (e) {
      setCurrent(undefined);
      setError(e instanceof Error ? e.message : "Failed to load the day");
    }
  }, [employeeId, date]);

  useEffect(() => {
    // A message about the previous person or day no longer applies; after a save it stays.
    setMsg(null);
    if (employeeId && date) void loadDay();
  }, [employeeId, date, loadDay]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q ? options.filter((o) => `${o.employeeCode} ${o.firstName} ${o.lastName}`.toLowerCase().includes(q)) : options;
    return list.slice(0, 200);
  }, [options, query]);

  async function save() {
    if (current === undefined) return;
    setSaving(true);
    setError(null);
    setMsg(null);
    const body: Record<string, unknown> = { employeeId, date, reason: form.reason };
    const was = { checkIn: clock(current?.checkInAt, timezone), checkOut: clock(current?.checkOutAt, timezone) };
    if (form.checkIn !== was.checkIn) body.checkIn = form.checkIn || null;
    if (form.checkOut !== was.checkOut) body.checkOut = form.checkOut || null;
    if (form.status) body.status = form.status;
    try {
      await post("/api/attendance/corrections", body);
      setMsg("Attendance corrected and recorded in the history.");
      await Promise.all([loadDay(), loadHistory()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Correction failed");
    }
    setSaving(false);
  }

  const reasonOk = form.reason.trim().length >= 10;
  const changed = current !== undefined && (
    form.status !== "" || form.checkIn !== clock(current?.checkInAt, timezone) || form.checkOut !== clock(current?.checkOutAt, timezone)
  );

  if (loading) return <Spinner label="Loading…" />;

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold text-slate-800">Attendance corrections</h1>
        <p className="text-sm text-slate-500">Fix a worker&apos;s day with a reason. The old and new values are kept.</p>
      </div>

      {msg && <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{msg}</p>}
      {error && (
        <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
          {current === undefined && employeeId && date && (
            <button type="button" className="ml-2 font-medium underline" onClick={() => void loadDay()}>Try again</button>
          )}
        </p>
      )}

      <Card title="Find the day">
        <div className="grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end">
          <Field label="Search employee" hint={`${options.length} employees`}>
            <div className="relative">
              <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" aria-hidden />
              <input className="input pl-8" placeholder="Code or name" aria-label="Search employee" value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
          </Field>
          <Field label="Employee">
            <select className="input" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
              <option value="">Choose…</option>
              {filtered.map((o) => (
                <option key={o.id} value={o.id}>{o.employeeCode} — {o.firstName} {o.lastName}</option>
              ))}
              {employeeId && !filtered.some((o) => o.id === employeeId) && <option value={employeeId}>Selected employee</option>}
            </select>
          </Field>
          <Field label="Date">
            <input type="date" className="input" max={todayISO()} value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
        </div>
      </Card>

      {current !== undefined && (
        <Card title="Correct this day" subtitle={`Times are company time (${timezone}). A check-out earlier than the check-in is the next morning.`}>
          <p className="mb-3 text-sm text-slate-600">
            Now: <b>{describe(current, timezone)}</b>
            {current?.shift && <span className="text-slate-400"> · shift {current.shift.name} {current.shift.startTime}–{current.shift.endTime}</span>}
          </p>
          {suspension && (
            <p role="note" className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
              Under disciplinary suspension on this day (case {suspension.caseNo}). The day cannot have punches or be marked present, late or half day; clear the punches or mark it absent.
            </p>
          )}
          {locked && (
            <p role="alert" className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{locked} This day cannot be corrected.</p>
          )}
          {pendingReg && !locked && (
            <p role="note" className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
              The employee&apos;s regularization request for this day is still pending ({clock(pendingReg.checkInAt, timezone)} → {clock(pendingReg.checkOutAt, timezone)}: “{pendingReg.reason}”). Saving a correction closes that request.
            </p>
          )}
          <fieldset disabled={!!locked} className="grid gap-3 disabled:opacity-60 sm:grid-cols-3">
            <Field label="Check-in" hint="Empty = no check-in">
              <input type="time" className="input" value={form.checkIn} onChange={(e) => setForm({ ...form, checkIn: e.target.value })} />
            </Field>
            <Field label="Check-out" hint="Empty = no check-out">
              <input type="time" className="input" value={form.checkOut} onChange={(e) => setForm({ ...form, checkOut: e.target.value })} />
            </Field>
            <Field label="Status" hint="Keep = computed from the times">
              <select className="input" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })}>
                <option value="">Keep / compute</option>
                {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            </Field>
          </fieldset>
          <div className="mt-3">
            <Field label="Reason (required, at least 10 characters)" hint="e.g. Machine at gate 2 was offline; IN time confirmed by supervisor">
              <textarea className="input" rows={2} maxLength={500} disabled={!!locked} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
            </Field>
          </div>
          <div className="mt-3 flex justify-end">
            <button className="btn-primary" disabled={!!locked || !reasonOk || !changed || saving} onClick={() => void save()}>
              <Save size={15} /> {saving ? "Saving…" : "Save correction"}
            </button>
          </div>
          {dayHistory.length > 0 && (
            <div className="mt-4 border-t border-slate-100 pt-3">
              <p className="mb-2 text-xs font-semibold uppercase text-slate-500">Earlier corrections of this day</p>
              <ul className="space-y-1 text-xs text-slate-600">
                {dayHistory.map((c) => (
                  <li key={c.id}>{new Date(c.createdAt).toLocaleString("en-IN")} · {c.correctedBy}: {describe(c.before, timezone)} ⇒ {describe(c.after, timezone)} — “{c.reason}”</li>
                ))}
              </ul>
            </div>
          )}
        </Card>
      )}

      <Card
        title="Correction history"
        subtitle="Every HR correction with the old and new values"
        action={<input type="month" aria-label="History month" className="input w-40" value={month} onChange={(e) => setMonth(e.target.value)} />}
      >
        {history.length === 0 ? (
          <EmptyState title="No corrections this month" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px]">
              <thead className="border-b border-slate-100">
                <tr>
                  <th className="th">Day</th>
                  <th className="th">Employee</th>
                  <th className="th">Before</th>
                  <th className="th">After</th>
                  <th className="th">Reason</th>
                  <th className="th">By</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {history.map((c) => (
                  <tr key={c.id}>
                    <td className="td whitespace-nowrap">{c.date.slice(0, 10)}</td>
                    <td className="td">{c.employee ? <>{c.employee.name} <span className="text-xs text-slate-400">{c.employee.code}</span></> : "—"}</td>
                    <td className="td text-xs text-slate-500">{describe(c.before, timezone)}</td>
                    <td className="td text-xs">
                      <Badge tone={statusTone(c.after.status)}>{c.after.status}</Badge> <span className="text-slate-600">{describe(c.after, timezone)}</span>
                    </td>
                    <td className="td max-w-[220px] text-xs text-slate-600">{c.reason}</td>
                    <td className="td text-xs text-slate-500">
                      <History size={12} className="mr-1 inline" aria-hidden />{c.correctedBy}
                      <span className="block text-[11px] text-slate-400">{new Date(c.createdAt).toLocaleString("en-IN")}</span>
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
