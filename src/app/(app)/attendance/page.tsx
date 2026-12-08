"use client";

import { useCallback, useEffect, useState } from "react";
import { LogIn, LogOut, FileEdit, MapPin } from "lucide-react";
import { api, post } from "@/lib/client";
import { Card, Badge, Spinner, Modal, Field, EmptyState, statusTone } from "@/components/ui";
import { fmtTime, fmtDate, fmtMinutes, todayISO, currentMonth } from "@/lib/utils";

interface Record {
  id: string;
  date: string;
  status: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  lateMinutes: number;
  workedMinutes: number;
  otMinutes: number;
  isRegularized: boolean;
  notes: string | null;
  source: string;
  employee?: { firstName: string; lastName: string; employeeCode: string };
  shiftType?: { name: string } | null;
}

export default function AttendancePage() {
  const [records, setRecords] = useState<Record[]>([]);
  const [isApprover, setIsApprover] = useState(false);
  const [month, setMonth] = useState(currentMonth());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [punching, setPunching] = useState(false);
  const [regOpen, setRegOpen] = useState(false);
  const [todayRec, setTodayRec] = useState<Record | null>(null);

  const [regForm, setRegForm] = useState({ date: todayISO(), checkIn: "09:00", checkOut: "18:00", reason: "" });
  const [regMsg, setRegMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api<{ records: Record[]; isApprover: boolean }>(`/api/attendance?month=${month}`);
      setRecords(data.records);
      setIsApprover(data.isApprover);
      const today = data.records.find((r) => r.date?.startsWith(todayISO()));
      setTodayRec(today ?? null);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
    setLoading(false);
  }, [month]);

  useEffect(() => {
    load();
  }, [load]);

  function getCoords(): Promise<{ lat: number; lng: number } | undefined> {
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve(undefined);
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
        () => resolve(undefined),
        { timeout: 5000 }
      );
    });
  }

  async function punch(kind: "in" | "out") {
    setPunching(true);
    setError(null);
    try {
      const coords = await getCoords();
      await post(`/api/attendance/check-${kind}`, coords ? { lat: coords.lat, lng: coords.lng } : {});
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Punch failed");
    }
    setPunching(false);
  }

  async function submitRegularization() {
    setRegMsg(null);
    try {
      await post("/api/attendance/regularize", regForm);
      setRegOpen(false);
      setRegMsg(null);
      await load();
    } catch (e) {
      setRegMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  const checkedIn = !!todayRec?.checkInAt;
  const checkedOut = !!todayRec?.checkOutAt;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Attendance</h1>
          <p className="text-sm text-slate-500">Geo punch-in, late detection and regularization</p>
        </div>
        <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="input w-44" />
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}

      {/* Punch card */}
      <Card>
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex-1">
            <p className="text-xs font-medium uppercase tracking-wide text-slate-400">Today · {fmtDate(new Date())}</p>
            <p className="mt-1 text-sm text-slate-600">
              {checkedIn ? (
                <>
                  Checked in at <b>{fmtTime(todayRec?.checkInAt)}</b>
                  {todayRec && todayRec.lateMinutes > 0 && <Badge tone="red">Late {todayRec.lateMinutes}m</Badge>}
                  {checkedOut && <> · Checked out at <b>{fmtTime(todayRec?.checkOutAt)}</b> · Worked <b>{fmtMinutes(todayRec?.workedMinutes ?? 0)}</b></>}
                </>
              ) : (
                "Not checked in yet"
              )}
            </p>
          </div>
          <div className="flex gap-2">
            {!checkedIn && (
              <button onClick={() => punch("in")} disabled={punching} className="btn-primary">
                <LogIn size={16} /> Check in
              </button>
            )}
            {checkedIn && !checkedOut && (
              <button onClick={() => punch("out")} disabled={punching} className="btn-danger">
                <LogOut size={16} /> Check out
              </button>
            )}
            <button onClick={() => setRegOpen(true)} className="btn-secondary">
              <FileEdit size={15} /> Regularize
            </button>
          </div>
        </div>
        <p className="mt-3 flex items-center gap-1.5 text-[11px] text-slate-400">
          <MapPin size={12} /> Punches capture your location (within the site geo-fence) for factory-floor accuracy.
        </p>
      </Card>

      {/* Records */}
      <Card title={`Records — ${month}`}>
        {loading ? (
          <Spinner />
        ) : records.length === 0 ? (
          <EmptyState title="No attendance records for this month" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px]">
              <thead className="border-b border-slate-100">
                <tr>
                  {isApprover && <th className="th">Employee</th>}
                  <th className="th">Date</th>
                  <th className="th">Shift</th>
                  <th className="th">In</th>
                  <th className="th">Out</th>
                  <th className="th">Status</th>
                  <th className="th">Worked</th>
                  <th className="th">OT</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {records.map((r) => (
                  <tr key={r.id} className="hover:bg-slate-50/60">
                    {isApprover && <td className="td font-medium">{r.employee?.firstName} {r.employee?.lastName}</td>}
                    <td className="td">{fmtDate(r.date)}</td>
                    <td className="td">{r.shiftType?.name ?? "—"}</td>
                    <td className="td">
                      {fmtTime(r.checkInAt)}
                      {r.lateMinutes > 0 && <span className="ml-1 text-xs text-red-500">+{r.lateMinutes}m</span>}
                    </td>
                    <td className="td">{fmtTime(r.checkOutAt)}</td>
                    <td className="td">
                      <Badge tone={statusTone(r.status)}>{r.status}</Badge>
                      {r.isRegularized && <span className="ml-1 text-[10px] text-slate-400">(reg.)</span>}
                    </td>
                    <td className="td">{r.workedMinutes ? fmtMinutes(r.workedMinutes) : "—"}</td>
                    <td className="td">{r.otMinutes ? <span className="font-medium text-emerald-700">{fmtMinutes(r.otMinutes)}</span> : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Regularize modal */}
      <Modal open={regOpen} onClose={() => setRegOpen(false)} title="Regularize attendance">
        <div className="space-y-3">
          <Field label="Date">
            <input type="date" className="input" value={regForm.date} onChange={(e) => setRegForm({ ...regForm, date: e.target.value })} />
          </Field>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="Check-in time">
              <input type="time" className="input" value={regForm.checkIn} onChange={(e) => setRegForm({ ...regForm, checkIn: e.target.value })} />
            </Field>
            <Field label="Check-out time">
              <input type="time" className="input" value={regForm.checkOut} onChange={(e) => setRegForm({ ...regForm, checkOut: e.target.value })} />
            </Field>
          </div>
          <Field label="Reason" hint="Missed punch, biometric issue, field duty...">
            <textarea className="input" rows={3} value={regForm.reason} onChange={(e) => setRegForm({ ...regForm, reason: e.target.value })} />
          </Field>
          {regMsg && <p className="text-xs text-red-600">{regMsg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setRegOpen(false)}>Cancel</button>
            <button className="btn-primary" onClick={submitRegularization} disabled={regForm.reason.length < 3}>Submit request</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
