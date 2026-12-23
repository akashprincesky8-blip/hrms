"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Plus, X } from "lucide-react";
import { api, post } from "@/lib/client";
import { Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import {
  type Capabilities, type Host, type VehicleFormState, type VehiclePassRow, type VisitorFormState, type VisitorPassRow, ErrorNote, StatusBadge,
  VehicleFields, VisitorFields, emptyVehicleForm, emptyVisitorForm, label, vehiclePayload, visitorPayload, when,
} from "./shared";

const approvalLink = (id: string | null) => id ? <Link href={`/approvals?id=${encodeURIComponent(id)}`} className="text-xs font-medium text-brand-700 hover:underline">Open approval</Link> : null;

/** Visitors I invited or am hosting; invite a visitor. */
export function MyVisitors({ caps }: { caps: Capabilities }) {
  const [rows, setRows] = useState<VisitorPassRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inviting, setInviting] = useState(false);
  const [cancelling, setCancelling] = useState<VisitorPassRow | null>(null);
  const [form, setForm] = useState<VisitorFormState>(emptyVisitorForm());
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows((await api<{ passes: VisitorPassRow[] }>("/api/gate/visitors?view=mine")).passes);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load your visitors");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  function startInvite() {
    const self: Host | null = caps.me.employeeId ? { id: caps.me.employeeId, code: "", name: "Me", department: null, plant: null } : null;
    setForm({ ...emptyVisitorForm(caps.plants.length === 1 ? caps.plants[0].id : ""), host: caps.invite.forOthers ? null : self });
    setActionError(null);
    setInviting(true);
  }

  async function submit() {
    setBusy(true);
    setActionError(null);
    try {
      if (cancelling) await post(`/api/gate/visitors/${encodeURIComponent(cancelling.id)}`, { action: "cancel", reason: reason.trim() });
      else {
        const payload = visitorPayload(form, false);
        // Inviting for oneself: the server takes the host from the session.
        if (form.host?.name === "Me") payload.hostEmployeeId = undefined;
        await post("/api/gate/visitors", payload);
      }
      toast.success(cancelling ? "Pass cancelled" : "Invitation sent for approval");
      setInviting(false); setCancelling(null); setReason("");
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not save");
    }
    setBusy(false);
  }

  const valid = cancelling
    ? reason.trim().length >= 5
    : form.name.trim().length >= 2 && form.phone.trim().length >= 7 && !!form.locationId && form.purpose.trim().length >= 3 && !!form.expectedAt && (!caps.invite.forOthers || !!form.host || !!caps.me.employeeId);

  return (
    <Card title="My visitors" subtitle="Invitations go for approval; share the pass number with your visitor" action={caps.invite.allowed ? <button className="btn-primary" onClick={startInvite}><Plus size={15} /> Invite visitor</button> : undefined}>
      <ErrorNote message={error} />
      {!rows && !error && <Spinner />}
      {rows && rows.length === 0 && <EmptyState title="No visitor passes yet" />}
      {rows && rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-slate-500"><tr><th className="py-2 pr-3">Visitor</th><th className="py-2 pr-3">Pass</th><th className="py-2 pr-3">Host / purpose</th><th className="py-2 pr-3">Window</th><th className="py-2 pr-3">Status</th><th /></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((p) => (
                <tr key={p.id}>
                  <td className="py-2 pr-3"><p className="font-medium text-slate-800">{p.visitor.name}</p><p className="text-xs text-slate-500">{[p.visitor.organisation, p.visitor.phone].filter(Boolean).join(" · ")}</p></td>
                  <td className="py-2 pr-3 text-xs text-slate-600">{p.passNo}<p className="text-slate-400">{p.plant.name}</p></td>
                  <td className="py-2 pr-3 text-xs text-slate-600">{p.host.name}<p className="text-slate-400">{p.purpose}</p></td>
                  <td className="py-2 pr-3 text-xs text-slate-600">{when(p.expectedAt)} – {when(p.validTo)}{p.checkInAt && <p>In {when(p.checkInAt)}{p.checkOutAt ? ` · Out ${when(p.checkOutAt)}` : ""}</p>}</td>
                  <td className="py-2 pr-3"><StatusBadge status={p.status} label={p.statusLabel} /><p className="mt-0.5">{approvalLink(p.approvalRequestId)}</p></td>
                  <td className="py-2 text-right">{(p.status === "PENDING" || p.status === "APPROVED") && <button className="btn-secondary" onClick={() => { setCancelling(p); setReason(""); setActionError(null); }}><X size={14} /> Cancel</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal open={inviting || !!cancelling} wide={inviting} onClose={() => !busy && (setInviting(false), setCancelling(null))} title={cancelling ? `Cancel pass ${cancelling.passNo}?` : "Invite a visitor"}>
        <div className="space-y-3 text-sm text-slate-600">
          {inviting && <VisitorFields form={form} setForm={setForm} plants={caps.plants} idTypes={caps.idTypes} walkIn={false} hostRequired={caps.invite.forOthers} />}
          {inviting && caps.invite.forOthers && !form.host && caps.me.employeeId && <p className="text-xs text-slate-500">No host chosen: you are the host.</p>}
          {cancelling && <Field label="Reason (at least 5 characters)"><textarea className="input min-h-[70px]" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} /></Field>}
          <ErrorNote message={actionError} />
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" disabled={busy} onClick={() => { setInviting(false); setCancelling(null); }}>Back</button>
            <button className="btn-primary" disabled={busy || !valid} onClick={submit}>{busy ? "Working..." : cancelling ? "Cancel pass" : "Send for approval"}</button>
          </div>
        </div>
      </Modal>
    </Card>
  );
}

/** Vehicle passes I requested; request one. */
export function MyVehicles({ caps }: { caps: Capabilities }) {
  const [rows, setRows] = useState<VehiclePassRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);
  const [cancelling, setCancelling] = useState<VehiclePassRow | null>(null);
  const [form, setForm] = useState<VehicleFormState>(emptyVehicleForm());
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setRows((await api<{ passes: VehiclePassRow[] }>("/api/gate/vehicles?view=mine")).passes);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load your vehicle passes");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function submit() {
    setBusy(true);
    setActionError(null);
    try {
      if (cancelling) await post(`/api/gate/vehicles/${encodeURIComponent(cancelling.id)}`, { action: "cancel", reason: reason.trim() });
      else await post("/api/gate/vehicles", vehiclePayload(form, false));
      toast.success(cancelling ? "Pass cancelled" : "Vehicle pass sent for approval");
      setRequesting(false); setCancelling(null); setReason("");
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not save");
    }
    setBusy(false);
  }

  const valid = cancelling ? reason.trim().length >= 5 : form.vehicleNo.trim().length >= 4 && form.driverName.trim().length >= 2 && !!form.locationId && !!form.expectedAt;

  return (
    <Card title="My vehicle passes" subtitle="Deliveries, dispatches and visiting vehicles; the desk can let a vehicle in from 6 hours before to 24 hours after the expected time"
      action={caps.invite.allowed ? <button className="btn-primary" onClick={() => { setForm(emptyVehicleForm(caps.plants.length === 1 ? caps.plants[0].id : "")); setActionError(null); setRequesting(true); }}><Plus size={15} /> Request vehicle pass</button> : undefined}>
      <ErrorNote message={error} />
      {!rows && !error && <Spinner />}
      {rows && rows.length === 0 && <EmptyState title="No vehicle passes yet" />}
      {rows && rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-slate-500"><tr><th className="py-2 pr-3">Vehicle</th><th className="py-2 pr-3">Pass</th><th className="py-2 pr-3">Driver</th><th className="py-2 pr-3">Timings</th><th className="py-2 pr-3">Status</th><th /></tr></thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((p) => (
                <tr key={p.id}>
                  <td className="py-2 pr-3"><p className="font-mono font-medium text-slate-800">{p.vehicleNo}</p><p className="text-xs text-slate-500">{label(p.vehicleType)} · {label(p.purpose)}</p></td>
                  <td className="py-2 pr-3 text-xs text-slate-600">{p.passNo}<p className="text-slate-400">{p.plant.name}</p></td>
                  <td className="py-2 pr-3 text-xs text-slate-600">{p.driverName}{p.driverPhone ? ` · ${p.driverPhone}` : ""}<p className="text-slate-400">{p.transporter ?? ""}</p></td>
                  <td className="py-2 pr-3 text-xs text-slate-600">Expected {when(p.expectedAt)}{p.inAt && <p>In {when(p.inAt)}</p>}{p.outAt && <p>Out {when(p.outAt)}</p>}{p.netWeightKg != null && <p>Net {p.netWeightKg} kg</p>}</td>
                  <td className="py-2 pr-3"><StatusBadge status={p.status} label={p.statusLabel} /><p className="mt-0.5">{approvalLink(p.approvalRequestId)}</p></td>
                  <td className="py-2 text-right">{(p.status === "PENDING" || p.status === "APPROVED") && <button className="btn-secondary" onClick={() => { setCancelling(p); setReason(""); setActionError(null); }}><X size={14} /> Cancel</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Modal open={requesting || !!cancelling} wide={requesting} onClose={() => !busy && (setRequesting(false), setCancelling(null))} title={cancelling ? `Cancel pass ${cancelling.passNo}?` : "Request a vehicle pass"}>
        <div className="space-y-3 text-sm text-slate-600">
          {requesting && <VehicleFields form={form} setForm={setForm} plants={caps.plants} caps={caps} walkIn={false} />}
          {cancelling && <Field label="Reason (at least 5 characters)"><textarea className="input min-h-[70px]" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} /></Field>}
          <ErrorNote message={actionError} />
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" disabled={busy} onClick={() => { setRequesting(false); setCancelling(null); }}>Back</button>
            <button className="btn-primary" disabled={busy || !valid} onClick={submit}>{busy ? "Working..." : cancelling ? "Cancel pass" : "Send for approval"}</button>
          </div>
        </div>
      </Modal>
    </Card>
  );
}
