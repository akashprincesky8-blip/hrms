"use client";

import { useEffect, useState } from "react";
import { Badge, Field } from "@/components/ui";
import { api } from "@/lib/client";

export type Status = "PENDING" | "APPROVED" | "REJECTED" | "CHECKED_IN" | "CHECKED_OUT" | "CANCELLED" | "EXPIRED";
export type Plant = { id: string; name: string };
export interface Capabilities {
  me: { role: string; employeeId: string | null };
  invite: { scope: string; allowed: boolean; forOthers: boolean };
  desk: { plants: Plant[]; blacklist: boolean } | null;
  plants: Plant[];
  vehicleTypes: string[];
  purposes: string[];
  idTypes: string[];
}
export interface VisitorItem { name: string; qty: number; serialNo?: string; returnable: boolean }
export interface VisitorPassRow {
  id: string; passNo: string; status: Status; statusLabel: string; purpose: string; expectedAt: string; validTo: string;
  safetyBriefed: boolean; items: VisitorItem[]; checkInAt: string | null; checkOutAt: string | null; approvalRequestId: string | null;
  plant: Plant; host: { id: string; name: string; code: string | null; department: string | null };
  visitor: { id: string; name: string; organisation: string | null; idType: string | null; idNumberLast4: string | null; blacklisted: boolean; phone: string | null };
  canCheckIn: boolean; overstay: boolean; mine: boolean;
}
export interface MaterialLine { description: string; qty: number; unit: string }
export interface VehiclePassRow {
  id: string; passNo: string; status: Status; statusLabel: string; vehicleNo: string; vehicleType: string; driverName: string;
  driverPhone: string | null; transporter: string | null; purpose: string; material: MaterialLine[]; expectedAt: string; validTo: string;
  inAt: string | null; outAt: string | null; inWeightKg: number | null; outWeightKg: number | null; netWeightKg: number | null;
  approvalRequestId: string | null; plant: Plant; canGateIn: boolean; mine: boolean;
}
export type Host = { id: string; code: string; name: string; department: string | null; plant: string | null };

export const STATUS_TONE: Record<Status, "slate" | "green" | "red" | "amber" | "blue" | "brand"> = {
  PENDING: "amber", APPROVED: "green", REJECTED: "red", CHECKED_IN: "blue", CHECKED_OUT: "slate", CANCELLED: "slate", EXPIRED: "slate",
};

export function StatusBadge({ status, label }: { status: Status; label: string }) {
  return <Badge tone={STATUS_TONE[status]}>{label}</Badge>;
}

export const when = (value: string | null) =>
  value ? new Date(value).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: true }) : "—";

/** `<input type="datetime-local">` value for a Date, in the browser's time zone. */
export function localInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
export const toIso = (local: string) => (local ? new Date(local).toISOString() : undefined);
/** Codes whose plain sentence case would be wrong (acronyms, proper names). */
const LABELS: Record<string, string> = { PAN: "PAN", VOTER_ID: "Voter ID", COMPANY_ID: "Company ID", AADHAAR: "Aadhaar" };
export const label = (value: string) => LABELS[value] ?? value.replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());

export function ErrorNote({ message }: { message: string | null }) {
  return message ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{message}</p> : null;
}

/** Search employees the viewer may name as host. */
export function HostPicker({ value, onChange }: { value: Host | null; onChange: (host: Host | null) => void }) {
  const [q, setQ] = useState("");
  const [hosts, setHosts] = useState<Host[]>([]);
  useEffect(() => {
    if (value) return;
    const timer = setTimeout(() => {
      api<{ hosts: Host[] }>(`/api/gate/hosts?q=${encodeURIComponent(q)}`).then((r) => setHosts(r.hosts)).catch(() => setHosts([]));
    }, 250);
    return () => clearTimeout(timer);
  }, [q, value]);
  if (value) {
    return (
      <div className="flex items-center justify-between rounded-lg border border-slate-200 px-3 py-2 text-sm">
        <span>{value.name} <span className="text-xs text-slate-400">{value.code}{value.department ? ` · ${value.department}` : ""}</span></span>
        <button type="button" className="text-xs font-medium text-brand-700 hover:underline" onClick={() => onChange(null)}>Change</button>
      </div>
    );
  }
  return (
    <div>
      <input className="input" placeholder="Search name or employee code" value={q} onChange={(e) => setQ(e.target.value)} />
      {hosts.length > 0 && (
        <ul className="mt-1 max-h-40 overflow-auto rounded-lg border border-slate-200 text-sm">
          {hosts.map((host) => (
            <li key={host.id}>
              <button type="button" className="w-full px-3 py-1.5 text-left hover:bg-slate-50" onClick={() => onChange(host)}>
                {host.name} <span className="text-xs text-slate-400">{host.code}{host.department ? ` · ${host.department}` : ""}{host.plant ? ` · ${host.plant}` : ""}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export interface VisitorFormState {
  name: string; phone: string; organisation: string; idType: string; idNumber: string;
  locationId: string; host: Host | null; purpose: string; expectedAt: string; validTo: string; items: string; approveNow: boolean;
}

export function emptyVisitorForm(locationId = ""): VisitorFormState {
  const now = new Date();
  return {
    name: "", phone: "", organisation: "", idType: "", idNumber: "", locationId, host: null, purpose: "",
    expectedAt: localInput(new Date(now.getTime() + 30 * 60_000)), validTo: localInput(new Date(now.getTime() + 8.5 * 3600_000)), items: "", approveNow: false,
  };
}

/** "Laptop (SN123), Tool kit x2" -> items. */
export function parseItems(text: string): VisitorItem[] {
  return text.split(",").map((part) => part.trim()).filter(Boolean).slice(0, 30).map((part) => {
    const qty = /\s+x(\d+)$/i.exec(part);
    const serial = /\(([^)]+)\)/.exec(part);
    const name = part.replace(/\s+x\d+$/i, "").replace(/\([^)]*\)/, "").trim().slice(0, 120) || "Item";
    return { name, qty: qty ? Math.max(1, Math.min(10000, Number(qty[1]))) : 1, serialNo: serial?.[1]?.trim().slice(0, 60), returnable: true };
  });
}

export function visitorPayload(form: VisitorFormState, walkIn: boolean) {
  return {
    visitor: {
      name: form.name.trim(), phone: form.phone.trim(), organisation: form.organisation.trim() || undefined,
      idType: form.idType || undefined, idNumber: form.idNumber.trim() || undefined,
    },
    locationId: form.locationId, hostEmployeeId: form.host?.id, purpose: form.purpose.trim(),
    expectedAt: walkIn ? undefined : toIso(form.expectedAt), validTo: toIso(form.validTo),
    items: parseItems(form.items), walkIn, approveNow: walkIn && form.approveNow,
  };
}

export function VisitorFields({ form, setForm, plants, idTypes, walkIn, hostRequired }: {
  form: VisitorFormState; setForm: (next: VisitorFormState) => void; plants: Plant[]; idTypes: string[]; walkIn: boolean; hostRequired: boolean;
}) {
  const set = (patch: Partial<VisitorFormState>) => setForm({ ...form, ...patch });
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Visitor name"><input className="input" value={form.name} maxLength={120} onChange={(e) => set({ name: e.target.value })} /></Field>
      <Field label="Mobile number"><input className="input" inputMode="tel" value={form.phone} maxLength={20} onChange={(e) => set({ phone: e.target.value })} /></Field>
      <Field label="Organisation (optional)"><input className="input" value={form.organisation} maxLength={150} onChange={(e) => set({ organisation: e.target.value })} /></Field>
      <Field label="Plant">
        <select className="input" value={form.locationId} onChange={(e) => set({ locationId: e.target.value })}>
          <option value="">Choose…</option>
          {plants.map((plant) => <option key={plant.id} value={plant.id}>{plant.name}</option>)}
        </select>
      </Field>
      <Field label="ID type (optional)">
        <select className="input" value={form.idType} onChange={(e) => set({ idType: e.target.value })}>
          <option value="">Not taken</option>
          {idTypes.map((type) => <option key={type} value={type}>{label(type)}</option>)}
        </select>
      </Field>
      <Field label="ID number (optional)" hint="Only the last 4 characters are kept">
        <input className="input" value={form.idNumber} maxLength={40} autoComplete="off" onChange={(e) => set({ idNumber: e.target.value })} />
      </Field>
      {hostRequired && <div className="sm:col-span-2"><Field label="Host (whom the visitor meets)"><HostPicker value={form.host} onChange={(host) => set({ host })} /></Field></div>}
      <div className="sm:col-span-2"><Field label="Purpose"><input className="input" value={form.purpose} maxLength={300} onChange={(e) => set({ purpose: e.target.value })} /></Field></div>
      {!walkIn && <Field label="Expected at"><input className="input" type="datetime-local" value={form.expectedAt} onChange={(e) => set({ expectedAt: e.target.value })} /></Field>}
      <Field label="Pass valid until"><input className="input" type="datetime-local" value={form.validTo} onChange={(e) => set({ validTo: e.target.value })} /></Field>
      <div className="sm:col-span-2">
        <Field label="Items carried (optional)" hint='Comma separated, e.g. "Laptop (SN 123), Tool kit x2"'>
          <input className="input" value={form.items} maxLength={1000} onChange={(e) => set({ items: e.target.value })} />
        </Field>
      </div>
    </div>
  );
}

export interface VehicleFormState {
  locationId: string; vehicleNo: string; vehicleType: string; driverName: string; driverPhone: string; transporter: string;
  purpose: string; material: string; expectedAt: string; approveNow: boolean;
}

export function emptyVehicleForm(locationId = ""): VehicleFormState {
  return { locationId, vehicleNo: "", vehicleType: "TRUCK", driverName: "", driverPhone: "", transporter: "", purpose: "DELIVERY", material: "", expectedAt: localInput(new Date(Date.now() + 60 * 60_000)), approveNow: false };
}

/** "Steel coils 12 NOS, Cement 40 BAGS" -> lines (last two words: qty and unit when numeric). */
export function parseMaterial(text: string): MaterialLine[] {
  return text.split(",").map((part) => part.trim()).filter(Boolean).slice(0, 50).map((part) => {
    const match = /^(.*?)\s+(\d+(?:\.\d+)?)\s*([A-Za-z]{1,12})?$/.exec(part);
    return match
      ? { description: match[1].slice(0, 160) || "Material", qty: Number(match[2]), unit: (match[3] ?? "NOS").toUpperCase() }
      : { description: part.slice(0, 160), qty: 1, unit: "LOT" };
  });
}

export function vehiclePayload(form: VehicleFormState, walkIn: boolean) {
  return {
    locationId: form.locationId, vehicleNo: form.vehicleNo.trim(), vehicleType: form.vehicleType, driverName: form.driverName.trim(),
    driverPhone: form.driverPhone.trim() || undefined, transporter: form.transporter.trim() || undefined, purpose: form.purpose,
    material: parseMaterial(form.material), expectedAt: walkIn ? undefined : toIso(form.expectedAt), walkIn, approveNow: walkIn && form.approveNow,
  };
}

export function VehicleFields({ form, setForm, plants, caps, walkIn }: { form: VehicleFormState; setForm: (next: VehicleFormState) => void; plants: Plant[]; caps: Capabilities; walkIn: boolean }) {
  const set = (patch: Partial<VehicleFormState>) => setForm({ ...form, ...patch });
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <Field label="Vehicle number"><input className="input uppercase" value={form.vehicleNo} maxLength={20} onChange={(e) => set({ vehicleNo: e.target.value })} /></Field>
      <Field label="Vehicle type">
        <select className="input" value={form.vehicleType} onChange={(e) => set({ vehicleType: e.target.value })}>
          {caps.vehicleTypes.map((type) => <option key={type} value={type}>{label(type)}</option>)}
        </select>
      </Field>
      <Field label="Driver name"><input className="input" value={form.driverName} maxLength={120} onChange={(e) => set({ driverName: e.target.value })} /></Field>
      <Field label="Driver mobile (optional)"><input className="input" inputMode="tel" value={form.driverPhone} maxLength={20} onChange={(e) => set({ driverPhone: e.target.value })} /></Field>
      <Field label="Transporter (optional)"><input className="input" value={form.transporter} maxLength={150} onChange={(e) => set({ transporter: e.target.value })} /></Field>
      <Field label="Purpose">
        <select className="input" value={form.purpose} onChange={(e) => set({ purpose: e.target.value })}>
          {caps.purposes.map((purpose) => <option key={purpose} value={purpose}>{label(purpose)}</option>)}
        </select>
      </Field>
      <Field label="Plant">
        <select className="input" value={form.locationId} onChange={(e) => set({ locationId: e.target.value })}>
          <option value="">Choose…</option>
          {plants.map((plant) => <option key={plant.id} value={plant.id}>{plant.name}</option>)}
        </select>
      </Field>
      {!walkIn && <Field label="Expected at"><input className="input" type="datetime-local" value={form.expectedAt} onChange={(e) => set({ expectedAt: e.target.value })} /></Field>}
      <div className="sm:col-span-2">
        <Field label="Material (optional)" hint='Comma separated, e.g. "Steel coils 12 NOS, Cement 40 BAGS"'>
          <input className="input" value={form.material} maxLength={2000} onChange={(e) => set({ material: e.target.value })} />
        </Field>
      </div>
    </div>
  );
}
