"use client";

import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Ban, LogIn, LogOut, RefreshCw, Truck, UserPlus } from "lucide-react";
import { api, post } from "@/lib/client";
import { Card, EmptyState, Field, Modal, Spinner, StatCard, toast } from "@/components/ui";
import {
  type Capabilities, type VehicleFormState, type VehiclePassRow, type VisitorFormState, type VisitorPassRow, ErrorNote, StatusBadge,
  VehicleFields, VisitorFields, emptyVehicleForm, emptyVisitorForm, label, vehiclePayload, visitorPayload, when,
} from "./shared";

type Pending =
  | { kind: "check-in"; pass: VisitorPassRow }
  | { kind: "check-out"; pass: VisitorPassRow }
  | { kind: "blacklist"; pass: VisitorPassRow }
  | { kind: "walk-in" }
  | { kind: "vehicle-at-gate" }
  | { kind: "vehicle-in"; pass: VehiclePassRow }
  | { kind: "vehicle-out"; pass: VehiclePassRow };

const today = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
};

/** The security desk's day at its plants: who is expected, who is inside, check-in/out, walk-ins. */
export function SecurityDesk({ caps }: { caps: Capabilities }) {
  const plants = caps.desk?.plants ?? [];
  const [locationId, setLocationId] = useState(plants.length === 1 ? plants[0].id : "");
  const [date, setDate] = useState(today());
  const [visitors, setVisitors] = useState<VisitorPassRow[] | null>(null);
  const [vehicles, setVehicles] = useState<VehiclePassRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [briefed, setBriefed] = useState(false);
  const [idType, setIdType] = useState("");
  const [idNumber, setIdNumber] = useState("");
  const [weight, setWeight] = useState("");
  const [reason, setReason] = useState("");
  const [visitorForm, setVisitorForm] = useState<VisitorFormState>(emptyVisitorForm());
  const [vehicleForm, setVehicleForm] = useState<VehicleFormState>(emptyVehicleForm());

  const load = useCallback(async () => {
    const qs = new URLSearchParams({ view: "desk", date });
    if (locationId) qs.set("locationId", locationId);
    try {
      const [v, t] = await Promise.all([
        api<{ passes: VisitorPassRow[] }>(`/api/gate/visitors?${qs}`),
        api<{ passes: VehiclePassRow[] }>(`/api/gate/vehicles?${qs}`),
      ]);
      setVisitors(v.passes);
      setVehicles(t.passes);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the desk");
    }
  }, [date, locationId]);

  useEffect(() => { void load(); }, [load]);

  function open(next: Pending) {
    setPending(next);
    setActionError(null);
    setBriefed(false); setIdType(""); setIdNumber(""); setWeight(""); setReason("");
    const plant = locationId || (plants.length === 1 ? plants[0].id : "");
    if (next.kind === "walk-in") setVisitorForm(emptyVisitorForm(plant));
    if (next.kind === "vehicle-at-gate") setVehicleForm(emptyVehicleForm(plant));
  }

  async function confirm() {
    if (!pending) return;
    setBusy(true);
    setActionError(null);
    try {
      const kg = weight.trim() ? Number(weight) : undefined;
      switch (pending.kind) {
        case "check-in":
          await post(`/api/gate/visitors/${encodeURIComponent(pending.pass.id)}`, { action: "check-in", safetyBriefed: briefed, idType: idType || undefined, idNumber: idNumber.trim() || undefined });
          break;
        case "check-out":
          await post(`/api/gate/visitors/${encodeURIComponent(pending.pass.id)}`, { action: "check-out" });
          break;
        case "blacklist":
          await post(`/api/gate/visitors/${encodeURIComponent(pending.pass.id)}`, { action: "blacklist", blacklisted: !pending.pass.visitor.blacklisted, reason: reason.trim() });
          break;
        case "walk-in":
          await post("/api/gate/visitors", visitorPayload(visitorForm, true));
          break;
        case "vehicle-at-gate":
          await post("/api/gate/vehicles", vehiclePayload(vehicleForm, true));
          break;
        case "vehicle-in":
        case "vehicle-out":
          await post(`/api/gate/vehicles/${encodeURIComponent(pending.pass.id)}`, { action: pending.kind === "vehicle-in" ? "in" : "out", weightKg: kg });
          break;
      }
      toast.success("Saved");
      setPending(null);
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Action failed");
    }
    setBusy(false);
  }

  const insideVisitors = visitors?.filter((p) => p.status === "CHECKED_IN") ?? [];
  const expectedVisitors = visitors?.filter((p) => p.status === "APPROVED" || p.status === "PENDING") ?? [];
  const doneVisitors = visitors?.filter((p) => !["CHECKED_IN", "APPROVED", "PENDING"].includes(p.status)) ?? [];
  const insideVehicles = vehicles?.filter((p) => p.status === "CHECKED_IN") ?? [];
  const otherVehicles = vehicles?.filter((p) => p.status !== "CHECKED_IN") ?? [];
  const weightOk = !weight.trim() || (Number(weight) > 0 && Number(weight) <= 200000);

  const visitorRow = (p: VisitorPassRow) => (
    <tr key={p.id}>
      <td className="py-2 pr-3">
        <p className="font-medium text-slate-800">{p.visitor.name}{p.visitor.blacklisted && <span className="ml-1 text-xs text-red-600">(blocked)</span>}</p>
        <p className="text-xs text-slate-500">{[p.visitor.organisation, p.visitor.phone, p.visitor.idNumberLast4 ? `ID ••••${p.visitor.idNumberLast4}` : null].filter(Boolean).join(" · ")}</p>
      </td>
      <td className="py-2 pr-3 text-xs text-slate-600">{p.passNo}<p className="text-slate-400">{p.plant.name}</p></td>
      <td className="py-2 pr-3 text-xs text-slate-600">{p.host.name}<p className="text-slate-400">{p.purpose}</p></td>
      <td className="py-2 pr-3 text-xs text-slate-600">{when(p.expectedAt)} – {when(p.validTo)}
        {p.checkInAt && <p className="text-slate-500">In {when(p.checkInAt)}{p.checkOutAt ? ` · Out ${when(p.checkOutAt)}` : ""}</p>}
        {p.items.length > 0 && <p className="text-slate-400">{p.items.map((i) => `${i.name}${i.qty > 1 ? ` x${i.qty}` : ""}`).join(", ")}</p>}
      </td>
      <td className="py-2 pr-3"><StatusBadge status={p.status} label={p.statusLabel} />{p.overstay && <p className="mt-0.5 text-xs font-medium text-red-600">Overstay</p>}</td>
      <td className="py-2 text-right">
        <div className="flex flex-wrap justify-end gap-1">
          {p.status === "APPROVED" && <button className="btn-primary" disabled={!p.canCheckIn} title={p.canCheckIn ? "" : "Outside the pass window"} onClick={() => open({ kind: "check-in", pass: p })}><LogIn size={14} /> Check in</button>}
          {p.status === "CHECKED_IN" && <button className="btn-secondary" onClick={() => open({ kind: "check-out", pass: p })}><LogOut size={14} /> Check out</button>}
          {caps.desk?.blacklist && <button className="btn-secondary" aria-label={p.visitor.blacklisted ? "Unblock visitor" : "Block visitor"} onClick={() => open({ kind: "blacklist", pass: p })}><Ban size={14} /></button>}
        </div>
      </td>
    </tr>
  );

  const vehicleRow = (p: VehiclePassRow) => (
    <tr key={p.id}>
      <td className="py-2 pr-3"><p className="font-mono font-medium text-slate-800">{p.vehicleNo}</p><p className="text-xs text-slate-500">{label(p.vehicleType)} · {label(p.purpose)}</p></td>
      <td className="py-2 pr-3 text-xs text-slate-600">{p.passNo}<p className="text-slate-400">{p.plant.name}</p></td>
      <td className="py-2 pr-3 text-xs text-slate-600">{p.driverName}{p.driverPhone ? ` · ${p.driverPhone}` : ""}<p className="text-slate-400">{p.transporter ?? ""}</p></td>
      <td className="py-2 pr-3 text-xs text-slate-600">Expected {when(p.expectedAt)}
        {p.inAt && <p>In {when(p.inAt)}{p.inWeightKg != null ? ` · ${p.inWeightKg} kg` : ""}</p>}
        {p.outAt && <p>Out {when(p.outAt)}{p.outWeightKg != null ? ` · ${p.outWeightKg} kg` : ""}</p>}
        {p.netWeightKg != null && <p className="font-medium text-slate-800">Net {p.netWeightKg} kg</p>}
        {p.material.length > 0 && <p className="text-slate-400">{p.material.map((m) => `${m.description} ${m.qty} ${m.unit}`).join(", ")}</p>}
      </td>
      <td className="py-2 pr-3"><StatusBadge status={p.status} label={p.statusLabel} /></td>
      <td className="py-2 text-right">
        {p.status === "APPROVED" && <button className="btn-primary" disabled={!p.canGateIn} title={p.canGateIn ? "" : "Outside the entry window"} onClick={() => open({ kind: "vehicle-in", pass: p })}><LogIn size={14} /> Gate in</button>}
        {p.status === "CHECKED_IN" && <button className="btn-secondary" onClick={() => open({ kind: "vehicle-out", pass: p })}><LogOut size={14} /> Gate out</button>}
      </td>
    </tr>
  );

  const table = (rows: ReactNode[], head: string[]) => (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="text-xs text-slate-500"><tr>{head.map((h) => <th key={h} className="py-2 pr-3">{h}</th>)}<th /></tr></thead>
        <tbody className="divide-y divide-slate-100">{rows}</tbody>
      </table>
    </div>
  );
  const visitorHead = ["Visitor", "Pass", "Host / purpose", "Window", "Status"];
  const vehicleHead = ["Vehicle", "Pass", "Driver", "Timings", "Status"];

  const valid = (() => {
    if (!pending) return false;
    if (pending.kind === "check-in") return briefed;
    if (pending.kind === "blacklist") return reason.trim().length >= 5;
    if (pending.kind === "walk-in") return visitorForm.name.trim().length >= 2 && visitorForm.phone.trim().length >= 7 && !!visitorForm.locationId && !!visitorForm.host && visitorForm.purpose.trim().length >= 3;
    if (pending.kind === "vehicle-at-gate") return vehicleForm.vehicleNo.trim().length >= 4 && vehicleForm.driverName.trim().length >= 2 && !!vehicleForm.locationId;
    if (pending.kind === "vehicle-in" || pending.kind === "vehicle-out") return weightOk;
    return true;
  })();

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Plant">
            <select className="input" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
              {plants.length > 1 && <option value="">All my plants</option>}
              {plants.map((plant) => <option key={plant.id} value={plant.id}>{plant.name}</option>)}
            </select>
          </Field>
          <Field label="Day"><input className="input" type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} /></Field>
          <button className="btn-secondary" aria-label="Refresh" onClick={() => void load()}><RefreshCw size={14} /></button>
        </div>
        <div className="flex flex-wrap gap-2">
          <button className="btn-primary" onClick={() => open({ kind: "walk-in" })}><UserPlus size={15} /> Walk-in visitor</button>
          <button className="btn-secondary" onClick={() => open({ kind: "vehicle-at-gate" })}><Truck size={15} /> Vehicle at gate</button>
        </div>
      </div>
      <ErrorNote message={error} />
      {!visitors && !error && <Spinner />}
      {visitors && vehicles && (
        <>
          <div className="grid gap-3 sm:grid-cols-4">
            <StatCard label="Visitors inside" value={insideVisitors.length} tone={insideVisitors.some((p) => p.overstay) ? "red" : "brand"} hint={insideVisitors.some((p) => p.overstay) ? "Someone overstayed" : undefined} />
            <StatCard label="Visitors expected" value={expectedVisitors.length} tone="amber" />
            <StatCard label="Vehicles inside" value={insideVehicles.length} />
            <StatCard label="Vehicles expected" value={otherVehicles.filter((p) => p.status === "APPROVED" || p.status === "PENDING").length} tone="amber" />
          </div>
          <Card title="Visitors inside now">{insideVisitors.length ? table(insideVisitors.map(visitorRow), visitorHead) : <EmptyState title="Nobody inside" />}</Card>
          <Card title="Expected visitors" subtitle="Check-in opens 60 minutes before the expected time; the safety briefing must be confirmed">
            {expectedVisitors.length ? table(expectedVisitors.map(visitorRow), visitorHead) : <EmptyState title="No visitors expected" />}
          </Card>
          <Card title="Vehicles">{vehicles.length ? table([...insideVehicles, ...otherVehicles].map(vehicleRow), vehicleHead) : <EmptyState title="No vehicles for this day" />}</Card>
          {doneVisitors.length > 0 && <Card title="Closed visitor passes">{table(doneVisitors.map(visitorRow), visitorHead)}</Card>}
        </>
      )}

      <Modal open={!!pending} wide={pending?.kind === "walk-in" || pending?.kind === "vehicle-at-gate"} onClose={() => !busy && setPending(null)} title={
        pending?.kind === "check-in" ? `Check in ${pending.pass.visitor.name}` : pending?.kind === "check-out" ? `Check out ${pending.pass.visitor.name}` :
        pending?.kind === "blacklist" ? (pending.pass.visitor.blacklisted ? "Unblock visitor" : "Block visitor") : pending?.kind === "walk-in" ? "Walk-in visitor" :
        pending?.kind === "vehicle-at-gate" ? "Vehicle at the gate" : pending?.kind === "vehicle-in" ? `Gate in ${pending.pass.vehicleNo}` : pending?.kind === "vehicle-out" ? `Gate out ${pending.pass.vehicleNo}` : ""
      }>
        <div className="space-y-3 text-sm text-slate-600">
          {pending?.kind === "check-in" && (
            <>
              <p>Pass {pending.pass.passNo} to meet {pending.pass.host.name} ({pending.pass.purpose}).</p>
              {!pending.pass.visitor.idNumberLast4 && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="ID type (optional)">
                    <select className="input" value={idType} onChange={(e) => setIdType(e.target.value)}>
                      <option value="">Not taken</option>
                      {caps.idTypes.map((type) => <option key={type} value={type}>{label(type)}</option>)}
                    </select>
                  </Field>
                  <Field label="ID number (optional)" hint="Only the last 4 characters are kept"><input className="input" value={idNumber} maxLength={40} autoComplete="off" onChange={(e) => setIdNumber(e.target.value)} /></Field>
                </div>
              )}
              <label className="flex items-start gap-2"><input type="checkbox" className="mt-0.5" checked={briefed} onChange={(e) => setBriefed(e.target.checked)} /> The visitor received the plant safety briefing and the PPE rules</label>
            </>
          )}
          {pending?.kind === "check-out" && <p>{pending.pass.items.length ? "Check the items carried in leave with the visitor: " + pending.pass.items.map((i) => `${i.name}${i.qty > 1 ? ` ×${i.qty}` : ""}${i.serialNo ? ` (SN ${i.serialNo})` : ""}`).join(", ") : "Record that the visitor left."}</p>}
          {pending?.kind === "blacklist" && (
            <>
              <p>{pending.pass.visitor.blacklisted ? "The visitor may be invited again." : "The visitor is refused at every plant and their approved passes are cancelled."}</p>
              <Field label="Reason (at least 5 characters)"><textarea className="input min-h-[70px]" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} /></Field>
            </>
          )}
          {pending?.kind === "walk-in" && (
            <>
              <VisitorFields form={visitorForm} setForm={setVisitorForm} plants={plants} idTypes={caps.idTypes} walkIn hostRequired />
              <label className="flex items-start gap-2"><input type="checkbox" className="mt-0.5" checked={visitorForm.approveNow} onChange={(e) => setVisitorForm({ ...visitorForm, approveNow: e.target.checked })} /> Approve at the desk now (recorded in the audit log); otherwise the pass goes for approval and the host is asked</label>
            </>
          )}
          {pending?.kind === "vehicle-at-gate" && (
            <>
              <VehicleFields form={vehicleForm} setForm={setVehicleForm} plants={plants} caps={caps} walkIn />
              <label className="flex items-start gap-2"><input type="checkbox" className="mt-0.5" checked={vehicleForm.approveNow} onChange={(e) => setVehicleForm({ ...vehicleForm, approveNow: e.target.checked })} /> Approve at the desk now (recorded in the audit log)</label>
            </>
          )}
          {(pending?.kind === "vehicle-in" || pending?.kind === "vehicle-out") && (
            <Field label="Weighbridge weight in kg (optional)" hint={pending.kind === "vehicle-out" && pending.pass.inWeightKg != null ? `In weight ${pending.pass.inWeightKg} kg; net is the difference` : undefined}>
              <input className="input" type="number" min={1} max={200000} step="0.01" value={weight} onChange={(e) => setWeight(e.target.value)} />
            </Field>
          )}
          <ErrorNote message={actionError} />
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setPending(null)} disabled={busy}>Back</button>
            <button className="btn-primary" onClick={confirm} disabled={busy || !valid}>{busy ? "Working..." : "Confirm"}</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
