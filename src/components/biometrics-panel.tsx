"use client";

/**
 * Face-attendance administration (Settings → Face attendance & devices).
 *
 * Three things HR needs:
 *  1. the company presence policy (face required, thresholds, buddy punches),
 *  2. the office device(s) — register, rotate the key, see the last attempts,
 *  3. who has actually enrolled a face, so nobody is stranded at the door.
 */
import { useCallback, useEffect, useState } from "react";
import { Fingerprint, KeyRound, Plus, RefreshCw, ScanFace, ShieldCheck, Trash2, UserCheck } from "lucide-react";
import { api, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner } from "@/components/ui";

interface Policy {
  faceRequired: boolean;
  matchThreshold: number;
  minimumQuality: number;
  passkeyRequired: boolean;
  buddyPunch: boolean;
  supervisorIds: string[];
}

interface Device {
  id: string;
  label: string;
  code: string;
  locationId: string | null;
  locationName: string | null;
  latitude: number | null;
  longitude: number | null;
  radius: number;
  requireFace: boolean;
  allowBuddy: boolean;
  isActive: boolean;
  lastSeenAt: string | null;
  direction?: "IN" | "OUT" | "BOTH";
  deviceType?: DeviceType;
  vendor?: string | null;
  model?: string | null;
  serialNo?: string | null;
  ipAddress?: string | null;
  heartbeatIntervalMin?: number;
}

type DeviceType = "FACE_KIOSK" | "BIOMETRIC_MACHINE" | "RFID_READER" | "PIN_TERMINAL";
const DEVICE_TYPES: { value: DeviceType; label: string }[] = [
  { value: "FACE_KIOSK", label: "Face kiosk (phone/tablet running /clock)" },
  { value: "BIOMETRIC_MACHINE", label: "Biometric machine (fingerprint/face terminal)" },
  { value: "RFID_READER", label: "RFID / card reader" },
  { value: "PIN_TERMINAL", label: "PIN terminal" },
];

interface Enrolment {
  employeeId: string;
  employeeCode: string;
  name: string;
  department: string | null;
  enrolled: boolean;
  templateCreatedAt: string | null;
  failedLastWeek: number;
}

interface Supervisor {
  id: string;
  name: string;
  role: string;
}

const EMPTY_DEVICE = {
  label: "", code: "", locationId: "", latitude: "", longitude: "", radius: 200, requireFace: true, allowBuddy: false,
  deviceType: "FACE_KIOSK" as DeviceType, direction: "BOTH" as "IN" | "OUT" | "BOTH", vendor: "", model: "", serialNo: "", ipAddress: "", heartbeatIntervalMin: 15,
};

export default function BiometricsPanel({ canManage }: { canManage: boolean }) {
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [locations, setLocations] = useState<{ id: string; name: string }[]>([]);
  const [enrolments, setEnrolments] = useState<Enrolment[]>([]);
  const [supervisors, setSupervisors] = useState<Supervisor[]>([]);
  const [lastWeek, setLastWeek] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deviceModal, setDeviceModal] = useState<{ id: string | null } | null>(null);
  const [form, setForm] = useState({ ...EMPTY_DEVICE });
  const [issuedKey, setIssuedKey] = useState<{ code: string; key: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [settings, dev, bio] = await Promise.all([
        api<{ biometrics?: Policy; viewer: { role: string } }>("/api/settings"),
        api<{ rows: Device[]; lastWeek: Record<string, number>; locations: { id: string; name: string }[] }>("/api/punch-devices"),
        api<{ enrolments: Enrolment[]; supervisors: Supervisor[]; failedLastWeek: number }>("/api/biometrics"),
      ]);
      setPolicy(settings.biometrics ?? null);
      setDevices(dev.rows);
      setLastWeek(dev.lastWeek ?? {});
      setLocations(dev.locations ?? []);
      setEnrolments(bio.enrolments);
      setSupervisors(bio.supervisors);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load attendance devices");
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function savePolicy(next: Policy) {
    setPolicy(next);
    try {
      await patch("/api/settings", { biometrics: next });
      setMsg("Presence policy saved. It applies to the next punch.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to save policy");
      void load();
    }
  }

  function openDevice(d?: Device) {
    setMsg(null);
    setError(null);
    setForm(
      d
        ? {
            label: d.label,
            code: d.code,
            locationId: d.locationId ?? "",
            latitude: d.latitude != null ? String(d.latitude) : "",
            longitude: d.longitude != null ? String(d.longitude) : "",
            radius: d.radius,
            requireFace: d.requireFace,
            allowBuddy: d.allowBuddy,
            deviceType: d.deviceType ?? "FACE_KIOSK",
            direction: d.direction ?? "BOTH",
            vendor: d.vendor ?? "",
            model: d.model ?? "",
            serialNo: d.serialNo ?? "",
            ipAddress: d.ipAddress ?? "",
            heartbeatIntervalMin: d.heartbeatIntervalMin ?? 15,
          }
        : { ...EMPTY_DEVICE },
    );
    setDeviceModal({ id: d?.id ?? null });
  }

  function useHere() {
    if (!navigator.geolocation) {
      setError("This browser cannot share its location");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => setForm((f) => ({ ...f, latitude: pos.coords.latitude.toFixed(6), longitude: pos.coords.longitude.toFixed(6) })),
      () => setError("Location permission denied — type the coordinates instead"),
      { enableHighAccuracy: true, timeout: 15000 },
    );
  }

  async function saveDevice() {
    if (!deviceModal) return;
    setError(null);
    const lat = form.latitude.trim();
    const lng = form.longitude.trim();
    if ((lat === "") !== (lng === "")) {
      setError("Enter both latitude and longitude, or leave both empty");
      return;
    }
    const payload = {
      label: form.label,
      locationId: form.locationId || null,
      latitude: lat === "" ? null : Number(lat),
      longitude: lng === "" ? null : Number(lng),
      radius: Math.round(form.radius),
      requireFace: form.requireFace,
      allowBuddy: form.allowBuddy,
      deviceType: form.deviceType,
      direction: form.direction,
      vendor: form.vendor.trim() || null,
      model: form.model.trim() || null,
      serialNo: form.serialNo.trim() || null,
      ipAddress: form.ipAddress.trim() || null,
      heartbeatIntervalMin: Math.round(form.heartbeatIntervalMin),
    };
    if (!Number.isInteger(payload.heartbeatIntervalMin) || payload.heartbeatIntervalMin < 1 || payload.heartbeatIntervalMin > 1440) {
      setError("Heartbeat interval must be between 1 and 1440 minutes");
      return;
    }
    try {
      if (deviceModal.id) {
        await post("/api/punch-devices", { action: "update", id: deviceModal.id, ...payload });
      } else {
        const created = await post<{ id: string; code: string; key: string }>("/api/punch-devices", { action: "create", code: form.code, ...payload });
        setIssuedKey({ code: created.code, key: created.key });
      }
      setDeviceModal(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to save device");
    }
  }

  async function toggleDevice(d: Device, field: "isActive" | "requireFace" | "allowBuddy"): Promise<boolean> {
    try {
      await post("/api/punch-devices", { action: "update", id: d.id, [field]: !d[field] });
      setDevices((all) => all.map((x) => (x.id === d.id ? { ...x, [field]: !d[field] } : x)));
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to update device");
      return false;
    }
  }

  /** Cut off (or restore) a lost or retired device: its key is refused at once while disabled. */
  async function setActive(d: Device) {
    const question = d.isActive
      ? `Disable "${d.label}" (${d.code})? The phone or machine using this device is refused at once and records no punches until you enable it again.`
      : `Enable "${d.label}" (${d.code}) again? Its current key starts working immediately.`;
    if (!window.confirm(question)) return;
    setMsg(null);
    setError(null);
    if (await toggleDevice(d, "isActive")) setMsg(d.isActive ? `${d.label} disabled. It cannot record punches until enabled again.` : `${d.label} enabled.`);
  }

  async function rotate(d: Device) {
    if (!window.confirm(`Issue a new key for "${d.label}"? The phone using the old key stops working immediately.`)) return;
    try {
      const data = await post<{ key: string }>("/api/punch-devices", { action: "rotate", id: d.id });
      setIssuedKey({ code: d.code, key: data.key });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to rotate the key");
    }
  }

  async function revokeEnrolment(row: Enrolment) {
    if (!window.confirm(`Remove the enrolled face of ${row.name}? They will not be able to punch by face until re-enrolled.`)) return;
    try {
      await post("/api/biometrics", { action: "revoke", employeeId: row.employeeId });
      setEnrolments((all) => all.map((x) => (x.employeeId === row.employeeId ? { ...x, enrolled: false, templateCreatedAt: null } : x)));
      setMsg(`Face removed for ${row.name}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to remove the face");
    }
  }

  if (loading) return <Spinner label="Loading attendance devices…" />;
  if (!policy) {
    // A refused request means a missing permission, not a missing setup step.
    const hint = error && /permission/i.test(error)
      ? "Your role does not have the “Manage attendance machines and punch imports” permission. An admin can grant it in Settings → Role permissions."
      : error ?? "Ask an admin to open Settings once.";
    return <EmptyState title="Face attendance & devices unavailable" hint={hint} />;
  }

  const enrolledCount = enrolments.filter((e) => e.enrolled).length;

  return (
    <div className="space-y-5">
      {msg && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{msg}</p>}
      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

      <Card
        title="Face attendance policy"
        subtitle="Applies to the shared office phone and to personal phones. Nothing is recorded when a requirement is not met."
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex items-start gap-2 text-sm text-slate-600">
            <input type="checkbox" className="mt-1" checked={policy.faceRequired} disabled={!canManage} onChange={(e) => setPolicy({ ...policy, faceRequired: e.target.checked })} />
            <span>
              Require a verified face for every punch
              <span className="block text-xs text-slate-400">Off = face is optional, other rules still apply.</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm text-slate-600">
            <input type="checkbox" className="mt-1" checked={policy.passkeyRequired} disabled={!canManage} onChange={(e) => setPolicy({ ...policy, passkeyRequired: e.target.checked })} />
            <span>
              Also require the phone&apos;s fingerprint / device unlock
              <span className="block text-xs text-slate-400">Only for employees who enrolled a passkey on their own phone.</span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-sm text-slate-600">
            <input type="checkbox" className="mt-1" checked={policy.buddyPunch} disabled={!canManage} onChange={(e) => setPolicy({ ...policy, buddyPunch: e.target.checked })} />
            <span>
              Let HR / Manager verify a coworker&apos;s punch
              <span className="block text-xs text-slate-400">The verifier&apos;s own face is matched in the same scan.</span>
            </span>
          </label>
          <Field label="Match threshold" hint={`${Math.round(policy.matchThreshold * 100)}% — higher is stricter`}>
            <input
              type="range"
              min={40}
              max={95}
              value={Math.round(policy.matchThreshold * 100)}
              disabled={!canManage}
              onChange={(e) => setPolicy({ ...policy, matchThreshold: Number(e.target.value) / 100 })}
            />
          </Field>
          <Field label="Minimum photo quality" hint="Reject blurry or badly lit frames before matching">
            <input type="number" className="input" min={30} max={99} value={policy.minimumQuality} disabled={!canManage} onChange={(e) => setPolicy({ ...policy, minimumQuality: Number(e.target.value) })} />
          </Field>
          <Field label="Allowed buddy verifiers" hint="Empty = any HR, Admin or Manager">
            <select
              className="input"
              multiple
              size={4}
              value={policy.supervisorIds}
              disabled={!canManage}
              onChange={(e) => setPolicy({ ...policy, supervisorIds: Array.from(e.target.selectedOptions, (o) => o.value) })}
            >
              {supervisors.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.role})
                </option>
              ))}
            </select>
          </Field>
        </div>
        {canManage && (
          <div className="mt-3 flex justify-end">
            <button className="btn-primary" onClick={() => void savePolicy(policy)}>
              <ShieldCheck size={15} /> Save presence policy
            </button>
          </div>
        )}
      </Card>

      <Card
        title="Office attendance devices"
        subtitle="A shared phone or tablet at the door. It punches by face for everyone — no employee login needed."
        action={
          canManage ? (
            <button className="btn-primary" onClick={() => openDevice()}>
              <Plus size={15} /> Register device
            </button>
          ) : undefined
        }
      >
        {issuedKey && (
          <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            <p className="font-semibold">Device key for {issuedKey.code} — shown once</p>
            <p className="mt-1 break-all font-mono text-xs">{issuedKey.key}</p>
            <p className="mt-1 text-xs">
              On the office phone open <b>/clock</b>, choose “Set up this phone” and paste this key. It is stored only on that phone; keep only a
              hash here.
            </p>
            <button className="btn-secondary mt-2" onClick={() => setIssuedKey(null)}>Done</button>
          </div>
        )}

        {devices.length === 0 ? (
          <EmptyState title="No office device yet" hint="Register the phone at your front desk to start face attendance." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase text-slate-400">
                <tr>
                  <th className="py-2">Device</th>
                  <th className="py-2">Location</th>
                  <th className="py-2">Records</th>
                  <th className="py-2">Face</th>
                  <th className="py-2">Buddy</th>
                  <th className="py-2">Last seen</th>
                  <th className="py-2">Status</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody>
                {devices.map((d) => (
                  <tr key={d.id} className={d.isActive ? "border-t border-slate-100" : "border-t border-slate-100 bg-slate-50 text-slate-400"}>
                    <td className="py-2">
                      <p className={d.isActive ? "font-medium text-slate-700" : "font-medium text-slate-400 line-through"}>{d.label}</p>
                      <p className="font-mono text-xs text-slate-400">{d.code}</p>
                    </td>
                    <td className="py-2 text-slate-600">
                      {d.locationName ?? "—"}
                      {d.latitude != null && <span className="block text-[11px] text-slate-400">{d.radius} m geofence</span>}
                    </td>
                    <td className="py-2">
                      <Badge tone={d.direction === "IN" ? "green" : d.direction === "OUT" ? "red" : "slate"}>
                        {d.direction === "IN" ? "check-in only" : d.direction === "OUT" ? "check-out only" : "in & out"}
                      </Badge>
                    </td>
                    <td className="py-2">
                      <button disabled={!canManage} onClick={() => void toggleDevice(d, "requireFace")}>
                        <Badge tone={d.requireFace ? "green" : "slate"}>{d.requireFace ? "required" : "off"}</Badge>
                      </button>
                    </td>
                    <td className="py-2">
                      <button disabled={!canManage} onClick={() => void toggleDevice(d, "allowBuddy")}>
                        <Badge tone={d.allowBuddy ? "green" : "slate"}>{d.allowBuddy ? "allowed" : "off"}</Badge>
                      </button>
                    </td>
                    <td className="py-2 text-xs text-slate-500">{d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString() : "never"}</td>
                    <td className="py-2">
                      <Badge tone={d.isActive ? "green" : "red"}>{d.isActive ? "active" : "disabled"}</Badge>
                    </td>
                    <td className="py-2">
                      {canManage && (
                        <div className="flex items-center justify-end gap-1">
                          <button className="rounded p-1 text-slate-400 hover:bg-slate-100" aria-label="Edit device" onClick={() => openDevice(d)}>
                            <Fingerprint size={15} />
                          </button>
                          <button className="rounded p-1 text-slate-400 hover:bg-slate-100" aria-label="New key" onClick={() => void rotate(d)}>
                            <KeyRound size={15} />
                          </button>
                          <button
                            className={d.isActive ? "btn-secondary !px-2 !py-1 text-xs text-red-700" : "btn-secondary !px-2 !py-1 text-xs"}
                            aria-label={`${d.isActive ? "Disable" : "Enable"} ${d.label}`}
                            onClick={() => void setActive(d)}
                          >
                            {d.isActive ? "Disable" : "Enable"}
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="mt-3 text-xs text-slate-400">
          Last 7 days: {lastWeek.MATCH ?? 0} accepted · {lastWeek.NO_MATCH ?? 0} did not match · {lastWeek.VERIFIED_OPERATOR ?? 0} supervisor checks.
        </p>
      </Card>

      <Card
        title={`Face enrolment (${enrolledCount}/${enrolments.length})`}
        subtitle="An employee enrols their own face once from their phone; HR can remove a template at any time."
        action={
          <button className="btn-secondary" onClick={() => void load()}>
            <RefreshCw size={14} /> Refresh
          </button>
        }
      >
        {enrolments.length === 0 ? (
          <EmptyState title="No active employees" />
        ) : (
          <div className="max-h-80 overflow-y-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-white text-left text-xs uppercase text-slate-400">
                <tr>
                  <th className="py-2">Employee</th>
                  <th className="py-2">Face</th>
                  <th className="py-2">Enrolled</th>
                  <th className="py-2">Misses 7d</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody>
                {enrolments.map((e) => (
                  <tr key={e.employeeId} className="border-t border-slate-100">
                    <td className="py-2">
                      <p className="font-medium text-slate-700">{e.name}</p>
                      <p className="text-xs text-slate-400">{e.employeeCode}{e.department ? ` · ${e.department}` : ""}</p>
                    </td>
                    <td className="py-2">
                      {e.enrolled ? (
                        <Badge tone="green"><UserCheck size={11} className="mr-1 inline" />enrolled</Badge>
                      ) : (
                        <Badge tone="amber"><ScanFace size={11} className="mr-1 inline" />not enrolled</Badge>
                      )}
                    </td>
                    <td className="py-2 text-xs text-slate-500">{e.templateCreatedAt ? new Date(e.templateCreatedAt).toLocaleDateString() : "—"}</td>
                    <td className="py-2 text-xs text-slate-500">{e.failedLastWeek || "—"}</td>
                    <td className="py-2 text-right">
                      {e.enrolled && canManage && (
                        <button className="rounded p-1 text-red-400 hover:bg-red-50" aria-label={`Remove face of ${e.name}`} onClick={() => void revokeEnrolment(e)}>
                          <Trash2 size={15} />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={!!deviceModal} onClose={() => setDeviceModal(null)} title={deviceModal?.id ? "Edit office device" : "Register office device"}>
        <div className="space-y-3">
          {error && <p role="alert" className="rounded bg-red-50 px-2 py-1 text-sm text-red-700">{error}</p>}
          <Field label="Name" hint="Shown on the kiosk, e.g. “Front gate phone”">
            <input className="input" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} />
          </Field>
          {!deviceModal?.id && (
            <Field label="Device code" hint="Short unique code stored with each punch, e.g. GATE1">
              <input className="input font-mono" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value.replace(/[^A-Za-z0-9_.-]/g, "") })} />
            </Field>
          )}
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="Device type">
              <select className="input" value={form.deviceType} onChange={(e) => setForm({ ...form, deviceType: e.target.value as DeviceType })}>
                {DEVICE_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </select>
            </Field>
            <Field label="Direction" hint="Face phone: IN only = the check-in phone, OUT only = the check-out phone. A machine fixed to IN or OUT overrides what it sends.">
              <select className="input" value={form.direction} onChange={(e) => setForm({ ...form, direction: e.target.value as "IN" | "OUT" | "BOTH" })}>
                <option value="BOTH">Both (IN and OUT)</option>
                <option value="IN">IN only (check-in phone)</option>
                <option value="OUT">OUT only (check-out phone)</option>
              </select>
            </Field>
          </div>
          {form.deviceType !== "FACE_KIOSK" && (
            <p className="rounded bg-slate-50 px-2 py-1 text-xs text-slate-500">
              Attendance machines push punches to <span className="font-mono">/api/devices/punches</span> with this device&apos;s key. The machine
              (or a bridge program) must be configured for that — see the device guide.
            </p>
          )}
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="Vendor"><input className="input" maxLength={80} value={form.vendor} onChange={(e) => setForm({ ...form, vendor: e.target.value })} /></Field>
            <Field label="Model"><input className="input" maxLength={80} value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} /></Field>
            <Field label="Serial number" hint="Unique within the company"><input className="input font-mono" maxLength={80} value={form.serialNo} onChange={(e) => setForm({ ...form, serialNo: e.target.value })} /></Field>
            <Field label="IP address" hint="IPv4 or IPv6, optional"><input className="input font-mono" maxLength={45} value={form.ipAddress} onChange={(e) => setForm({ ...form, ipAddress: e.target.value })} /></Field>
          </div>
          <Field label="Heartbeat interval (minutes)" hint="Offline after twice this long without a heartbeat or punch">
            <input type="number" className="input" min={1} max={1440} value={form.heartbeatIntervalMin} onChange={(e) => setForm({ ...form, heartbeatIntervalMin: Number(e.target.value) })} />
          </Field>
          <Field label="Linked work location" hint="Optional — used for site reporting">
            <select className="input" value={form.locationId} onChange={(e) => setForm({ ...form, locationId: e.target.value })}>
              <option value="">Not linked</option>
              {locations.map((l) => (
                <option key={l.id} value={l.id}>{l.name}</option>
              ))}
            </select>
          </Field>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Latitude"><input className="input" value={form.latitude} onChange={(e) => setForm({ ...form, latitude: e.target.value })} /></Field>
            <Field label="Longitude"><input className="input" value={form.longitude} onChange={(e) => setForm({ ...form, longitude: e.target.value })} /></Field>
          </div>
          <button type="button" className="btn-secondary w-full" onClick={useHere}>Use this device&apos;s location</button>
          <Field label="Geofence radius (m)" hint="The phone itself must stay near the office">
            <input type="number" className="input" value={form.radius} onChange={(e) => setForm({ ...form, radius: Number(e.target.value) })} />
          </Field>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={form.requireFace} onChange={(e) => setForm({ ...form, requireFace: e.target.checked })} /> Require a face scan on this device
          </label>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={form.allowBuddy} onChange={(e) => setForm({ ...form, allowBuddy: e.target.checked })} /> Allow HR/Manager to verify a coworker here
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <button className="btn-secondary" onClick={() => setDeviceModal(null)}>Cancel</button>
            <button className="btn-primary" onClick={() => void saveDevice()} disabled={form.label.trim().length < 2 || (!deviceModal?.id && !form.code)}>
              {deviceModal?.id ? "Save device" : "Register & get key"}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
