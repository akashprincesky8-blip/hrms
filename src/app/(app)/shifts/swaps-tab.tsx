"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Spinner, statusTone, toast } from "@/components/ui";
import { fmtDate } from "@/lib/utils";
import { errorText, isoDate, shiftIso, type PersonOption } from "./shared";

interface SwapShift { id: string; code: string; name: string; startTime: string; endTime: string }
interface Swap {
  id: string; date: string | null; status: string; reason: string | null; createdAt: string; decidedAt: string | null;
  requester: PersonOption; target: PersonOption;
  fromShift: SwapShift | null; toShift: SwapShift | null;
  stage: "COLLEAGUE" | "APPROVAL"; approvalRequestId: string | null;
}
interface DayView { status: string; shift: { id: string; code: string; name: string } | null }
interface Colleague extends PersonOption { day: DayView | null }

function stageLabel(s: Swap) {
  if (s.status !== "PENDING") return s.status.charAt(0) + s.status.slice(1).toLowerCase();
  return s.stage === "COLLEAGUE" ? "Waiting for colleague" : "Waiting for approval";
}

function SwapTable({ swaps, actions }: { swaps: Swap[]; actions?: (s: Swap) => ReactNode }) {
  if (!swaps.length) return <EmptyState title="Nothing here yet" />;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[640px] text-sm">
        <thead className="border-b border-slate-100">
          <tr><th className="th">Date</th><th className="th">Requested by</th><th className="th">With</th><th className="th">Swap</th><th className="th">Status</th>{actions && <th className="th" />}</tr>
        </thead>
        <tbody className="divide-y divide-slate-50">
          {swaps.map((s) => (
            <tr key={s.id}>
              <td className="td whitespace-nowrap">{s.date ? fmtDate(s.date) : "—"}</td>
              <td className="td">{s.requester.firstName} {s.requester.lastName}</td>
              <td className="td">{s.target.firstName} {s.target.lastName}</td>
              <td className="td whitespace-nowrap">{s.fromShift?.code ?? "?"} ⇄ {s.toShift?.code ?? "?"}{s.reason && <div className="text-[11px] text-slate-400">{s.reason}</div>}</td>
              <td className="td"><Badge tone={statusTone(s.status)}>{stageLabel(s)}</Badge>{s.approvalRequestId && <Link className="ml-2 text-xs text-brand-700 underline" href={`/approvals?id=${s.approvalRequestId}`}>approval</Link>}</td>
              {actions && <td className="td whitespace-nowrap text-xs">{actions(s)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function SwapsTab({ hasEmployee, canManage }: { hasEmployee: boolean; canManage: boolean }) {
  const [data, setData] = useState<{ mine: Swap[]; toMe: Swap[]; all: Swap[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [date, setDate] = useState(() => shiftIso(isoDate(new Date()), 1));
  const [day, setDay] = useState<{ me: DayView | null; colleagues: Colleague[]; reason?: string } | null>(null);
  const [targetId, setTargetId] = useState("");
  const [reason, setReason] = useState("");
  const [formMsg, setFormMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api<{ mine: Swap[]; toMe: Swap[]; all: Swap[] }>("/api/shifts/swaps"));
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!hasEmployee || !date) return;
    setTargetId("");
    void api<{ me: DayView | null; colleagues: Colleague[]; reason?: string }>(`/api/shifts/swaps?view=colleagues&date=${date}`).then(setDay).catch((e) => setFormMsg(errorText(e)));
  }, [hasEmployee, date]);

  async function act(s: Swap, action: "accept" | "decline" | "cancel") {
    const prompt = action === "decline" ? window.prompt("Reason (optional)") : action === "cancel" ? (window.confirm("Withdraw this swap request?") ? "" : null) : "";
    if (prompt === null) return;
    try {
      await post(`/api/shifts/swaps/${s.id}`, { action, ...(prompt ? { reason: prompt } : {}) });
      toast.success(action === "accept" ? "Accepted; sent for approval" : action === "decline" ? "Declined" : "Withdrawn");
      await load();
    } catch (e) {
      setError(errorText(e));
    }
  }

  async function request() {
    setFormMsg(null);
    try {
      await post("/api/shifts/swaps", { targetId, date, ...(reason.trim() ? { reason: reason.trim() } : {}) });
      toast.success("Swap requested; your colleague has been notified");
      setTargetId(""); setReason("");
      await load();
    } catch (e) {
      setFormMsg(errorText(e));
    }
  }

  if (!data && !error) return <Spinner />;
  const meOk = day?.me?.status === "SHIFT";
  const candidates = (day?.colleagues ?? []).filter((c) => c.day?.status === "SHIFT" && c.day.shift?.id !== day?.me?.shift?.id);

  return (
    <div className="space-y-4">
      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
      {hasEmployee && (
        <Card title="Request a swap" subtitle="Trade your shift with a colleague of your department at your plant for one future day. They accept first, then it goes for approval.">
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Date"><input type="date" className="input" min={shiftIso(isoDate(new Date()), 1)} value={date} onChange={(e) => setDate(e.target.value)} /></Field>
            <Field label="Colleague" hint={day ? (meOk ? `You are on ${day.me?.shift?.name}` : day.reason ?? "You are not on a shift that day") : undefined}>
              <select className="input" value={targetId} disabled={!meOk} onChange={(e) => setTargetId(e.target.value)}>
                <option value="">{candidates.length ? "Select colleague" : "No colleague on another shift"}</option>
                {candidates.map((c) => <option key={c.id} value={c.id}>{c.firstName} {c.lastName} · {c.day?.shift?.name}</option>)}
              </select>
            </Field>
            <Field label="Reason (optional)"><input className="input" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          </div>
          {formMsg && <p className="mt-2 text-xs text-red-600">{formMsg}</p>}
          <div className="mt-3 flex justify-end"><button className="btn-primary" disabled={!targetId} onClick={request}>Request swap</button></div>
        </Card>
      )}
      {hasEmployee && (
        <Card title="Requests to me">
          <SwapTable swaps={data?.toMe ?? []} actions={(s) => s.status === "PENDING" && s.stage === "COLLEAGUE" ? (
            <><button className="mr-3 text-brand-700 underline" onClick={() => void act(s, "accept")}>Accept</button><button className="text-red-600 underline" onClick={() => void act(s, "decline")}>Decline</button></>
          ) : null} />
        </Card>
      )}
      {hasEmployee && (
        <Card title="My requests">
          <SwapTable swaps={data?.mine ?? []} actions={(s) => s.status === "PENDING" ? <button className="text-red-600 underline" onClick={() => void act(s, "cancel")}>Withdraw</button> : null} />
        </Card>
      )}
      {canManage && (
        <Card title="All swaps" subtitle="Approvers decide accepted swaps from the Approvals inbox">
          <SwapTable swaps={data?.all ?? []} />
        </Card>
      )}
    </div>
  );
}
