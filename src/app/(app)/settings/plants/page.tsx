"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Factory, Pencil, Plus, Save, Trash2, Users } from "lucide-react";
import { api, del, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtDate } from "@/lib/utils";

type Kind = "PLANT" | "OFFICE" | "WAREHOUSE" | "SITE";
interface Plant {
  id: string; name: string; address: string | null; code: string | null; kind: Kind; state: string | null; isActive: boolean;
  headEmployeeId: string | null; headEmployee: { id: string; employeeCode: string; name: string; status: string } | null;
  pfEstablishmentCode?: string | null; esiEmployerCode?: string | null; factoryLicenceNo?: string | null; factoryLicenceValidTo?: string | null;
  ptRegistrationNo?: string | null; lwfRegistrationNo?: string | null;
  minWageIndustry: string | null; minWageZone: string | null;
  geoLat?: number | null; geoLng?: number | null; geoFenceRadiusM: number; employeeCount: number; userAccessCount?: number;
}
interface StateOption { code: string; name: string }
interface MinWageOptions { industries: string[]; zones: string[] }
interface EmployeeOption { id: string; employeeCode: string; firstName: string; lastName: string }
interface AccessUser {
  id: string; email: string; role: string; isActive: boolean; locationIds: string[]; limitable: boolean;
  employee: { firstName: string; lastName: string; employeeCode: string } | null;
}

const KINDS: { value: Kind; label: string }[] = [
  { value: "PLANT", label: "Plant / factory" }, { value: "OFFICE", label: "Office" },
  { value: "WAREHOUSE", label: "Warehouse" }, { value: "SITE", label: "Site" },
];

const EMPTY = {
  name: "", code: "", kind: "PLANT" as Kind, state: "", address: "", headEmployeeId: "", isActive: true,
  pfEstablishmentCode: "", esiEmployerCode: "", factoryLicenceNo: "", factoryLicenceValidTo: "",
  ptRegistrationNo: "", lwfRegistrationNo: "", minWageIndustry: "", minWageZone: "", geoLat: "", geoLng: "", geoFenceRadiusM: 200,
};
type Form = typeof EMPTY;

const DAY = 86_400_000;
/** Days until the licence lapses (negative once expired), counted on calendar dates. */
function licenceDaysLeft(validTo: string | null | undefined): number | null {
  if (!validTo) return null;
  const today = new Date();
  const todayUtc = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  return Math.round((new Date(validTo.slice(0, 10)).getTime() - todayUtc) / DAY);
}

function LicenceBadge({ validTo }: { validTo: string | null | undefined }) {
  const days = licenceDaysLeft(validTo);
  if (days == null) return <span className="text-xs text-slate-400">—</span>;
  if (days < 0) return <Badge tone="red">Expired {fmtDate(validTo)}</Badge>;
  if (days <= 60) return <Badge tone="amber">Expires in {days} day{days === 1 ? "" : "s"}</Badge>;
  return <span className="text-xs text-slate-600">Valid to {fmtDate(validTo)}</span>;
}

export default function PlantsPage() {
  const [plants, setPlants] = useState<Plant[]>([]);
  const [states, setStates] = useState<StateOption[]>([]);
  const [minWageOptions, setMinWageOptions] = useState<MinWageOptions>({ industries: [], zones: [] });
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [users, setUsers] = useState<AccessUser[]>([]);
  const [role, setRole] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [modal, setModal] = useState<{ id: string | null } | null>(null);
  const [form, setForm] = useState<Form>(EMPTY);
  const [modalMsg, setModalMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [accessUser, setAccessUser] = useState<AccessUser | null>(null);
  const [accessIds, setAccessIds] = useState<string[]>([]);
  const [userQuery, setUserQuery] = useState("");

  const isEditor = role === "ADMIN" || role === "HR";
  const isAdmin = role === "ADMIN";

  const load = useCallback(async () => {
    setError(null);
    try {
      const me = await api<{ user: { role: string } }>("/api/auth/me");
      setRole(me.user.role);
      const loc = await api<{ locations: Plant[]; states: StateOption[]; minWageOptions?: MinWageOptions }>("/api/locations");
      setPlants(loc.locations);
      setStates(loc.states);
      setMinWageOptions(loc.minWageOptions ?? { industries: [], zones: [] });
      if (["ADMIN", "HR"].includes(me.user.role)) {
        const opts = await api<{ employees: EmployeeOption[] }>("/api/employees?view=options&for=plants.manage");
        setEmployees(opts.employees);
      }
      if (me.user.role === "ADMIN") setUsers((await api<{ users: AccessUser[] }>("/api/users/plants")).users);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load plants");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const plantName = useMemo(() => new Map(plants.map((p) => [p.id, p.code ? `${p.code} · ${p.name}` : p.name])), [plants]);
  const stateName = useMemo(() => new Map(states.map((s) => [s.code, s.name])), [states]);
  const licenceAlerts = plants.filter((p) => p.isActive && (licenceDaysLeft(p.factoryLicenceValidTo) ?? 999) <= 60).length;

  function open(plant?: Plant) {
    setModalMsg(null);
    setForm(plant ? {
      name: plant.name, code: plant.code ?? "", kind: plant.kind, state: plant.state ?? "", address: plant.address ?? "",
      headEmployeeId: plant.headEmployeeId ?? "", isActive: plant.isActive,
      pfEstablishmentCode: plant.pfEstablishmentCode ?? "", esiEmployerCode: plant.esiEmployerCode ?? "",
      factoryLicenceNo: plant.factoryLicenceNo ?? "", factoryLicenceValidTo: plant.factoryLicenceValidTo?.slice(0, 10) ?? "",
      ptRegistrationNo: plant.ptRegistrationNo ?? "", lwfRegistrationNo: plant.lwfRegistrationNo ?? "",
      minWageIndustry: plant.minWageIndustry ?? "", minWageZone: plant.minWageZone ?? "",
      geoLat: plant.geoLat != null ? String(plant.geoLat) : "", geoLng: plant.geoLng != null ? String(plant.geoLng) : "",
      geoFenceRadiusM: plant.geoFenceRadiusM,
    } : EMPTY);
    setModal({ id: plant?.id ?? null });
  }

  async function save() {
    if (!modal) return;
    setModalMsg(null);
    const lat = form.geoLat.trim(), lng = form.geoLng.trim();
    if ((lat === "") !== (lng === "")) { setModalMsg("Enter both latitude and longitude, or leave both empty"); return; }
    if (lat && (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng)))) { setModalMsg("Latitude and longitude must be numbers"); return; }
    const body = {
      name: form.name, code: form.code.trim() || null, kind: form.kind, state: form.state || null, address: form.address || null,
      headEmployeeId: form.headEmployeeId || null, isActive: form.isActive,
      pfEstablishmentCode: form.pfEstablishmentCode.trim() || null, esiEmployerCode: form.esiEmployerCode.trim() || null,
      factoryLicenceNo: form.factoryLicenceNo.trim() || null, factoryLicenceValidTo: form.factoryLicenceValidTo || null,
      ptRegistrationNo: form.ptRegistrationNo.trim() || null, lwfRegistrationNo: form.lwfRegistrationNo.trim() || null,
      minWageIndustry: form.minWageIndustry.trim() || null, minWageZone: form.minWageZone.trim() || null,
      geoLat: lat ? Number(lat) : null, geoLng: lng ? Number(lng) : null, geoFenceRadiusM: Math.round(form.geoFenceRadiusM),
    };
    setSaving(true);
    try {
      if (modal.id) await patch(`/api/locations?id=${modal.id}`, body);
      else await post("/api/locations", body);
      toast.success(modal.id ? "Plant updated" : "Plant added");
      setModal(null);
      await load();
    } catch (e) {
      setModalMsg(e instanceof Error ? e.message : "Could not save the plant");
    } finally {
      setSaving(false);
    }
  }

  /** Deactivate (or reactivate) a plant: its history stays linked to it. */
  async function setActive(plant: Plant, isActive: boolean) {
    try {
      await patch(`/api/locations?id=${plant.id}`, { isActive });
      toast.success(isActive ? `${plant.name} reactivated` : `${plant.name} deactivated`);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not update the plant");
    }
  }

  async function remove(plant: Plant) {
    if (!window.confirm(`Delete ${plant.name}? This cannot be undone.`)) return;
    try {
      await del(`/api/locations?id=${plant.id}`);
      toast.success("Plant deleted");
      await load();
    } catch (e) {
      const message = e instanceof Error ? e.message : "Could not delete the plant";
      // A plant with payslips, incidents, devices... is kept: offer to deactivate it.
      if (plant.isActive && /deactivate it instead/i.test(message) && window.confirm(`${message}.\n\nDeactivate ${plant.name} now?`)) {
        await setActive(plant, false);
        return;
      }
      toast.error(message);
    }
  }

  function openAccess(user: AccessUser) {
    setAccessUser(user);
    setAccessIds(user.locationIds);
  }

  async function saveAccess() {
    if (!accessUser) return;
    setSaving(true);
    try {
      await api("/api/users/plants", { method: "PUT", body: JSON.stringify({ userId: accessUser.id, locationIds: accessIds }) });
      toast.success(accessIds.length ? "Plant access saved" : "Plant limit removed — this user sees all plants");
      setAccessUser(null);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save plant access");
    } finally {
      setSaving(false);
    }
  }

  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => ({ ...f, [key]: value }));
  const text = (key: keyof Form, label: string, hint?: string, placeholder?: string) => (
    <Field label={label} hint={hint}>
      <input className="input" value={String(form[key])} placeholder={placeholder} onChange={(e) => set(key, e.target.value as never)} />
    </Field>
  );

  const filteredUsers = users.filter((u) => {
    const q = userQuery.trim().toLowerCase();
    if (!q) return true;
    return [u.email, u.employee?.firstName, u.employee?.lastName, u.employee?.employeeCode].some((v) => v?.toLowerCase().includes(q));
  });

  if (loading) return <Spinner label="Loading plants..." />;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Plants & locations</h1>
          <p className="text-sm text-slate-500">Plant master with statutory registrations, and which plants each user may see</p>
        </div>
        <div className="flex gap-2">
          <Link href="/settings" className="btn-secondary">Back to settings</Link>
          {isAdmin && <Link href="/settings/permissions" className="btn-secondary">Role permissions</Link>}
          {isEditor && <button className="btn-primary" onClick={() => open()}><Plus size={15} /> Add plant</button>}
        </div>
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {licenceAlerts > 0 && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
          {licenceAlerts} active plant{licenceAlerts === 1 ? " has a" : "s have"} factory licence expired or expiring within 60 days.
        </p>
      )}

      <Card title="Plant master" subtitle="Code, state and registrations drive plant-wise statutory work">
        {plants.length === 0 ? (
          <EmptyState title="No plants yet" hint="Add your plants, offices or sites, then assign employees to them" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-slate-500">
                  <th className="py-1.5 pr-3">Plant</th><th className="pr-3">Type</th><th className="pr-3">State</th>
                  <th className="pr-3">Head</th><th className="pr-3">Factory licence</th><th className="pr-3">Employees</th><th className="pr-3">Status</th><th />
                </tr>
              </thead>
              <tbody>
                {plants.map((p) => (
                  <tr key={p.id} className="border-t border-slate-100 align-top">
                    <td className="py-2 pr-3">
                      <span className="font-medium text-slate-700">{p.name}</span> {p.code && <span className="text-xs text-slate-400">{p.code}</span>}
                      {p.address && <p className="max-w-xs truncate text-[11px] text-slate-500">{p.address}</p>}
                      {isEditor && (p.pfEstablishmentCode || p.esiEmployerCode) && (
                        <p className="text-[11px] text-slate-500">{[p.pfEstablishmentCode && `PF ${p.pfEstablishmentCode}`, p.esiEmployerCode && `ESI ${p.esiEmployerCode}`].filter(Boolean).join(" · ")}</p>
                      )}
                    </td>
                    <td className="pr-3 text-xs text-slate-600">{KINDS.find((k) => k.value === p.kind)?.label ?? p.kind}</td>
                    <td className="pr-3 text-xs text-slate-600">{p.state ? `${p.state} · ${stateName.get(p.state) ?? ""}` : "—"}</td>
                    <td className="pr-3 text-xs text-slate-600">
                      {p.headEmployee ? <>{p.headEmployee.name} <span className="text-slate-400">{p.headEmployee.employeeCode}</span>{p.headEmployee.status === "EXITED" && <> <Badge tone="red">Exited</Badge></>}</> : "—"}
                    </td>
                    <td className="pr-3">{isEditor ? <><LicenceBadge validTo={p.factoryLicenceValidTo} />{p.factoryLicenceNo && <p className="text-[11px] text-slate-400">{p.factoryLicenceNo}</p>}</> : <span className="text-xs text-slate-400">—</span>}</td>
                    <td className="pr-3 text-xs text-slate-600">{p.employeeCount}</td>
                    <td className="pr-3">{p.isActive ? <Badge tone="green">Active</Badge> : <Badge>Inactive</Badge>}</td>
                    <td className="whitespace-nowrap text-right">
                      {isEditor && (
                        <>
                          <button onClick={() => open(p)} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label={`Edit ${p.name}`}><Pencil size={14} /></button>
                          <button onClick={() => setActive(p, !p.isActive)} className="rounded px-1.5 py-1 text-xs text-slate-500 hover:bg-slate-100 hover:text-slate-700" aria-label={`${p.isActive ? "Deactivate" : "Reactivate"} ${p.name}`}>{p.isActive ? "Deactivate" : "Reactivate"}</button>
                          <button onClick={() => remove(p)} className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" aria-label={`Delete ${p.name}`}><Trash2 size={14} /></button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {isAdmin && (
        <Card
          title="Plant access per user"
          subtitle="A user with no plants selected sees every plant. Administrators always see every plant."
          action={<input className="input !w-56 !py-1.5" placeholder="Search users" aria-label="Search users" value={userQuery} onChange={(e) => setUserQuery(e.target.value)} />}
        >
          {filteredUsers.length === 0 ? (
            <EmptyState title="No users found" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-slate-500">
                    <th className="py-1.5 pr-3">User</th><th className="pr-3">Role</th><th className="pr-3">Plants</th><th />
                  </tr>
                </thead>
                <tbody>
                  {filteredUsers.map((u) => (
                    <tr key={u.id} className="border-t border-slate-100">
                      <td className="py-2 pr-3">
                        <span className="font-medium text-slate-700">{u.employee ? `${u.employee.firstName} ${u.employee.lastName}` : u.email}</span>
                        <p className="text-[11px] text-slate-500">{u.email}{u.isActive ? "" : " · inactive"}</p>
                      </td>
                      <td className="pr-3 text-xs text-slate-600">{u.role}</td>
                      <td className="pr-3 text-xs">
                        {!u.limitable ? <span className="text-slate-400">{u.role === "ADMIN" ? "All plants (administrator)" : "Not applicable"}</span>
                          : u.locationIds.length === 0 ? <Badge tone="blue">All plants</Badge>
                          : <span className="text-slate-700">{u.locationIds.map((id) => plantName.get(id) ?? id).join(", ")}</span>}
                      </td>
                      <td className="whitespace-nowrap text-right">
                        {u.limitable && (
                          <button onClick={() => openAccess(u)} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label={`Edit plant access for ${u.email}`}><Users size={14} /></button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      <Modal open={!!modal} onClose={() => setModal(null)} title={modal?.id ? "Edit plant" : "Add plant"} wide>
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-3">
            {text("name", "Name", undefined, "Pune Plant 1")}
            {text("code", "Plant code", "Unique in the company", "PUN1")}
            <Field label="Type">
              <select className="input" value={form.kind} onChange={(e) => set("kind", e.target.value as Kind)}>
                {KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
              </select>
            </Field>
            <Field label="State / UT" hint="Drives state-wise PT, LWF and minimum wages">
              <select className="input" value={form.state} onChange={(e) => set("state", e.target.value)}>
                <option value="">Not set</option>
                {states.map((s) => <option key={s.code} value={s.code}>{s.code} · {s.name}</option>)}
              </select>
            </Field>
            <Field label="Plant head">
              <select className="input" value={form.headEmployeeId} onChange={(e) => set("headEmployeeId", e.target.value)}>
                <option value="">None</option>
                {employees.map((e) => <option key={e.id} value={e.id}>{e.employeeCode} · {e.firstName} {e.lastName}</option>)}
              </select>
            </Field>
            <Field label="Status">
              <label className="flex items-center gap-2 py-2 text-sm text-slate-700">
                <input type="checkbox" checked={form.isActive} onChange={(e) => set("isActive", e.target.checked)} /> Active
              </label>
            </Field>
          </div>
          <Field label="Address">
            <input className="input" value={form.address} onChange={(e) => set("address", e.target.value)} />
          </Field>
          <div>
            <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500"><Factory size={13} /> Statutory registrations</p>
            <div className="grid gap-3 sm:grid-cols-3">
              {text("pfEstablishmentCode", "PF establishment code")}
              {text("esiEmployerCode", "ESI employer code")}
              {text("ptRegistrationNo", "PT registration no.")}
              {text("lwfRegistrationNo", "LWF registration no.")}
              {text("factoryLicenceNo", "Factory licence no.")}
              <Field label="Factory licence valid to">
                <input type="date" className="input" value={form.factoryLicenceValidTo} onChange={(e) => set("factoryLicenceValidTo", e.target.value)} />
              </Field>
            </div>
          </div>
          <div>
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Minimum wages</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Minimum-wage industry" hint="As written in the published minimum-wage rule">
                <input className="input" list="min-wage-industries" maxLength={200} value={form.minWageIndustry} placeholder="Engineering industry" onChange={(e) => set("minWageIndustry", e.target.value)} />
              </Field>
              <Field label="Minimum-wage zone" hint="Zone or area of this plant in that rule">
                <input className="input" list="min-wage-zones" maxLength={100} value={form.minWageZone} placeholder="Zone I" onChange={(e) => set("minWageZone", e.target.value)} />
              </Field>
            </div>
            <datalist id="min-wage-industries">{minWageOptions.industries.map((v) => <option key={v} value={v} />)}</datalist>
            <datalist id="min-wage-zones">{minWageOptions.zones.map((v) => <option key={v} value={v} />)}</datalist>
            {minWageOptions.industries.length === 0 && (
              <p className="mt-1 text-[11px] text-slate-500">No published minimum-wage rule yet; publish one on the Statutory rules page to get suggestions here.</p>
            )}
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            {text("geoLat", "Latitude", "For the punch geo-fence")}
            {text("geoLng", "Longitude")}
            <Field label="Geo-fence radius (m)">
              <input type="number" className="input" min={25} max={5000} value={form.geoFenceRadiusM} onChange={(e) => set("geoFenceRadiusM", Number(e.target.value))} />
            </Field>
          </div>
          {modalMsg && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{modalMsg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setModal(null)}>Cancel</button>
            <button className="btn-primary" onClick={save} disabled={saving}><Save size={15} /> {saving ? "Saving..." : "Save plant"}</button>
          </div>
        </div>
      </Modal>

      <Modal open={!!accessUser} onClose={() => setAccessUser(null)} title={`Plant access · ${accessUser?.email ?? ""}`}>
        <div className="space-y-3">
          <p className="text-xs text-slate-500">Select the plants this user may see. Leave all unticked to let them see every plant.</p>
          {plants.length === 0 ? <EmptyState title="No plants yet" /> : (
            <div className="max-h-72 space-y-1 overflow-auto">
              {plants.map((p) => (
                <label key={p.id} className="flex items-center gap-2 rounded px-2 py-1.5 text-sm text-slate-700 hover:bg-slate-50">
                  <input type="checkbox" checked={accessIds.includes(p.id)} onChange={(e) => setAccessIds((ids) => e.target.checked ? [...ids, p.id] : ids.filter((id) => id !== p.id))} />
                  {plantName.get(p.id)} {!p.isActive && <Badge>Inactive</Badge>}
                </label>
              ))}
            </div>
          )}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setAccessIds([])}>Clear (all plants)</button>
            <button className="btn-primary" onClick={saveAccess} disabled={saving}><Save size={15} /> {saving ? "Saving..." : "Save access"}</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
