"use client";

import { useCallback, useEffect, useState } from "react";
import { Save, Plus, Trash2, Building2, Cake, Megaphone, BadgeCheck, Sparkles, KeyRound, MapPin, Pencil, CalendarDays, LocateFixed, Factory, ListChecks, ShieldCheck, Scale, FileText, Timer } from "lucide-react";
import Link from "next/link";
import { api, patch, post, del } from "@/lib/client";
import { ALLOWED_GST_RATES, LEGACY_GST_RATES } from "@/lib/billing";
import { Card, Spinner, Field, Modal, EmptyState } from "@/components/ui";
import BiometricsPanel from "@/components/biometrics-panel";
import TerminalPinsPanel from "@/components/terminal-pins-panel";
import { fmtDate, fmtInstantDate } from "@/lib/utils";
import { DEFAULT_MAX_DEDUCTION_PERCENT } from "@/lib/rules";

interface OtRules {
  enabled: boolean; minMinutesPerBlock: number; roundingMinutes: number;
  weekdayMultiplier: number; weekOffMultiplier: number; holidayMultiplier: number;
  nightShiftExtra: number; dailyCapHours: number; weeklyCapHours: number;
  monthlyCapHours: number; requirePreApproval: boolean; autoDetectFromAttendance: boolean;
}
interface LateRules {
  graceMinutes: number; lateMarksBeforeHalfDay: number;
  deductionType: string; perMinuteAmount: number; lateMarkAmount: number;
  escalationAfterCount: number; allowRegularization: boolean;
  minHalfDayMinutes?: number;
}
interface PayrollRules {
  workingDaysPerMonth: number; hoursPerDay: number; countryPreset: "IN" | "NONE";
  pfWageCeiling: number; pfEmployeeRate: number; esiGrossCeiling: number; esiEmployeeRate: number;
  ptAnnualSlabs: { from: number; to: number; monthly: number }[];
  tdsSlabs: { upto: number; rate: number }[]; standardDeduction: number;
  tdsRebateLimit?: number; tdsCessRate?: number;
  /** Company policy: block payroll when a payslip is below the minimum wage (default off: warning only). */
  minWage?: { block: boolean };
  /** Company policy: total deductions as a percent of the month's wages (1-100, default 50). */
  maxDeductionPercent?: number;
  // Other keys (encashment, fnf) come from GET and are sent back unchanged.
}
interface Dept { id: string; name: string; code: string; _count: { employees: number } }
interface Designation { id: string; title: string; level: number }
interface Holiday { id: string; name: string; date: string; isPaid: boolean; region: string | null }
interface WorkLocation { id: string; name: string; address: string | null; state?: string | null; geoLat?: number | null; geoLng?: number | null; geoFenceRadiusM: number; employeeCount: number; hasGeoFence: boolean }
interface StateOption { code: string; name: string }
interface LeaveTypeRow {
  id: string; name: string; code: string; annualQuota: number; accrualPerMonth: number;
  isCarryForward: boolean; maxCarryForward: number; isEncashable: boolean; requiresDocument: boolean; isPaid: boolean;
  sandwichRule: boolean; accrualMode: "ANNUAL" | "MONTHLY";
  requestCount: number; balanceCount: number;
}
type LocationForm = { name: string; address: string; state: string; geoLat: string; geoLng: string; geoFenceRadiusM: number };
type LeaveTypeForm = Omit<LeaveTypeRow, "id" | "requestCount" | "balanceCount">;
const EMPTY_LOCATION: LocationForm = { name: "", address: "", state: "", geoLat: "", geoLng: "", geoFenceRadiusM: 200 };
const EMPTY_LEAVE_TYPE: LeaveTypeForm = { name: "", code: "", annualQuota: 12, accrualPerMonth: 0, isCarryForward: false, maxCarryForward: 0, isEncashable: false, requiresDocument: false, isPaid: true, sandwichRule: false, accrualMode: "ANNUAL" };
interface Announcement { id: string; title: string; body: string; publishedAt: string }
interface AppUser { id: string; email: string; role: string; isActive: boolean; mustChangePassword: boolean; employee?: { firstName: string; lastName: string; employeeCode: string } | null }

interface Billing {
  companyGstin?: string; companyStateCode?: string; companyAddress?: string; companyBank?: string;
  invoicePrefix?: string; tallyEndpoint?: string; tallyVersion?: string;
  tallyCompany?: string; tallyEducationMode?: boolean;
  salesLedger?: string; cgstLedger?: string; sgstLedger?: string; igstLedger?: string;
  roundOffLedger?: string; defaultGstRate?: number; termsText?: string;
}

export default function SettingsPage() {
  const [companyName, setCompanyName] = useState("");
  const [weekOffDay, setWeekOffDay] = useState(0);
  const [timezone, setTimezone] = useState("Asia/Kolkata");
  const [enforceGeoFence, setEnforceGeoFence] = useState(false);
  const [attendanceLockRequired, setAttendanceLockRequired] = useState(false);
  const [duplicatePunchMinutes, setDuplicatePunchMinutes] = useState(2);
  const [ot, setOt] = useState<OtRules | null>(null);
  const [late, setLate] = useState<LateRules | null>(null);
  const [indianEntity,setIndianEntity] = useState(true);
  const [payroll, setPayroll] = useState<PayrollRules | null>(null);
  const [billing, setBilling] = useState<Billing>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [msg, setMsgState] = useState<string | null>(null);
  const [err, setErrState] = useState<string | null>(null);
  // One banner at a time: green for success, red for errors.
  const setMsg = (text: string | null) => { setMsgState(text); setErrState(null); };
  const setErr = (text: string | null) => { setErrState(text); setMsgState(null); };
  const [resetLogin, setResetLogin] = useState<{ email: string; password: string } | null>(null);

  // Org data
  const [departments, setDepartments] = useState<Dept[]>([]);
  const [designations, setDesignations] = useState<Designation[]>([]);
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [holidayYear, setHolidayYear] = useState(new Date().getFullYear());
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [isEditor, setIsEditor] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [users, setUsers] = useState<AppUser[]>([]);
  const [locations, setLocations] = useState<WorkLocation[]>([]);
  const [states, setStates] = useState<StateOption[]>([]);
  // The device and PIN sections call APIs that refuse roles without the permission.
  const [canManageDevices, setCanManageDevices] = useState(false);
  const [canManagePins, setCanManagePins] = useState(false);
  const [leaveTypes, setLeaveTypes] = useState<LeaveTypeRow[]>([]);
  const [locationModal, setLocationModal] = useState<{ id: string | null } | null>(null);
  const [locationForm, setLocationForm] = useState<LocationForm>(EMPTY_LOCATION);
  const [locating, setLocating] = useState(false);
  const [leaveTypeModal, setLeaveTypeModal] = useState<{ id: string | null } | null>(null);
  const [leaveTypeForm, setLeaveTypeForm] = useState<LeaveTypeForm>(EMPTY_LEAVE_TYPE);

  // New-item modals
  const [orgModal, setOrgModal] = useState<"DEPARTMENT" | "DESIGNATION" | null>(null);
  const [orgForm, setOrgForm] = useState({ name: "", code: "", level: 1 });
  const [orgEditId, setOrgEditId] = useState<string | null>(null);
  const [holidayOpen, setHolidayOpen] = useState(false);
  const [holidayForm, setHolidayForm] = useState({ name: "", date: "", isPaid: true });
  const [holidayEditId, setHolidayEditId] = useState<string | null>(null);
  const [announceOpen, setAnnounceOpen] = useState(false);
  const [announceForm, setAnnounceForm] = useState({ title: "", body: "" });
  const [modalMsg, setModalMsg] = useState<string | null>(null);
  const [aiPoints, setAiPoints] = useState("");
  const [aiTone, setAiTone] = useState("formal");
  const [aiBusy, setAiBusy] = useState(false);
  const [section, setSection] = useState<"rules" | "devices" | "terminal">("rules");

  const load = useCallback(async () => {
    try {
      const data = await api<{
        company: { country:string; name: string; timezone: string; settings?: { weekOffDays: number; enforceGeoFence: boolean } };
        settings: { otRules: OtRules; lateRules: LateRules; payrollRules: PayrollRules; enforceGeoFence: boolean };
        billing: Billing;
        attendanceLock?: { attendanceLockRequired: boolean; duplicatePunchMinutes: number };
        viewer: { role: string; canManageDevices?: boolean; canManagePins?: boolean };
      }>("/api/settings");
      setIndianEntity(data.company.country === "IN");
      setCompanyName(data.company.name);
      setWeekOffDay(data.company.settings?.weekOffDays ?? 0);
      setTimezone(data.company.timezone || "Asia/Kolkata");
      setEnforceGeoFence(data.settings.enforceGeoFence);
      setAttendanceLockRequired(data.attendanceLock?.attendanceLockRequired ?? false);
      setDuplicatePunchMinutes(data.attendanceLock?.duplicatePunchMinutes ?? 2);
      setOt(data.settings.otRules);
      setLate(data.settings.lateRules);
      setPayroll(data.settings.payrollRules);
      setBilling(data.billing ?? {});
      setIsEditor(["ADMIN", "HR"].includes(data.viewer.role));
      setIsAdmin(data.viewer.role === "ADMIN");
      setCanManageDevices(data.viewer.canManageDevices === true);
      setCanManagePins(data.viewer.canManagePins === true);
      // A deep link to a section this role cannot open falls back to the rules.
      setSection((s) => (s === "devices" && !data.viewer.canManageDevices) || (s === "terminal" && !data.viewer.canManagePins) ? "rules" : s);

      const [org, hol, ann, loc, lt] = await Promise.all([
        api<{ departments: Dept[]; designations: Designation[] }>("/api/departments"),
        api<{ holidays: Holiday[]; year: number }>("/api/holidays"),
        api<{ announcements: Announcement[] }>("/api/announcements"),
        api<{ locations: WorkLocation[]; states?: StateOption[] }>("/api/locations"),
        api<{ leaveTypes: LeaveTypeRow[] }>("/api/leave/types"),
      ]);
      setLocations(loc.locations);
      setStates(loc.states ?? []);
      setLeaveTypes(lt.leaveTypes);
      setDepartments(org.departments);
      setDesignations(org.designations);
      setHolidays(hol.holidays);
      setHolidayYear(hol.year);
      setAnnouncements(ann.announcements);
      if (data.viewer.role === "ADMIN") {
        const userData = await api<{ users: AppUser[] }>("/api/users");
        setUsers(userData.users);
      }
      setMsg(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to load");
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Deep link: /settings?section=devices (or terminal) opens that tab.
  const [deepLinked, setDeepLinked] = useState(false);
  useEffect(() => {
    const wanted = new URLSearchParams(window.location.search).get("section");
    if (wanted === "devices" || wanted === "terminal") {
      setSection(wanted);
      setDeepLinked(true);
    }
  }, []);
  useEffect(() => {
    if (deepLinked && !loading) document.getElementById("settings-sections")?.scrollIntoView({ block: "start" });
  }, [deepLinked, loading]);

  async function save() {
    setSaving(true);
    setMsg(null);
    if (!Number.isInteger(duplicatePunchMinutes) || duplicatePunchMinutes < 1 || duplicatePunchMinutes > 30) {
      setErr("Duplicate punch window must be a whole number of minutes from 1 to 30");
      setSaving(false);
      return;
    }
    try {
      await patch("/api/settings", { name: companyName, timezone, enforceGeoFence, weekOffDay, otRules: ot, lateRules: late, payrollRules: payroll, billing, attendanceLockRequired, duplicatePunchMinutes });
      setMsg("Settings saved. Rule engines apply to all new punches immediately.");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to save");
    }
    setSaving(false);
  }

  async function createOrg() {
    if (!orgModal) return;
    setModalMsg(null);
    try {
      const body = orgModal === "DEPARTMENT"
        ? { kind: "DEPARTMENT", name: orgForm.name, code: orgForm.code || orgForm.name.slice(0, 5).toUpperCase() }
        : { kind: "DESIGNATION", name: orgForm.name, level: orgForm.level };
      if (orgEditId) await patch("/api/departments", { ...body, id: orgEditId });
      else await post("/api/departments", body);
      setOrgEditId(null);
      setOrgModal(null);
      setOrgForm({ name: "", code: "", level: 1 });
      const org = await api<{ departments: Dept[]; designations: Designation[] }>("/api/departments");
      setDepartments(org.departments);
      setDesignations(org.designations);
    } catch (e) {
      setModalMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  function openOrg(kind: "DEPARTMENT" | "DESIGNATION", item?: { id: string; name: string; code?: string; level?: number }) {
    setModalMsg(null);
    setOrgEditId(item?.id ?? null);
    setOrgForm({ name: item?.name ?? "", code: item?.code ?? "", level: item?.level ?? 1 });
    setOrgModal(kind);
  }

  async function removeOrg(kind: "DEPARTMENT" | "DESIGNATION", id: string, name: string) {
    if (!window.confirm(`Delete ${kind === "DEPARTMENT" ? "department" : "designation"} "${name}"?`)) return;
    try {
      await del(`/api/departments?kind=${kind}&id=${id}`);
      const org = await api<{ departments: Dept[]; designations: Designation[] }>("/api/departments");
      setDepartments(org.departments);
      setDesignations(org.designations);
      setMsg(`${name} deleted`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to delete");
    }
  }

  async function loadHolidays(year: number) {
    try {
      const hol = await api<{ holidays: Holiday[]; year: number }>(`/api/holidays?year=${year}`);
      setHolidays(hol.holidays);
      setHolidayYear(hol.year);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to load holidays");
    }
  }

  async function createHoliday() {
    setModalMsg(null);
    try {
      if (holidayEditId) await patch("/api/holidays", { ...holidayForm, id: holidayEditId });
      else await post("/api/holidays", holidayForm);
      setHolidayOpen(false);
      setHolidayEditId(null);
      setHolidayForm({ name: "", date: "", isPaid: true });
      // Show the year the new holiday falls in (next year's holidays are
      // usually added in December).
      await loadHolidays(Number(holidayForm.date.slice(0, 4)));
    } catch (e) {
      setModalMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  async function createAnnouncement() {
    setModalMsg(null);
    try {
      await post("/api/announcements", announceForm);
      setAnnounceOpen(false);
      setAnnounceForm({ title: "", body: "" });
      const ann = await api<{ announcements: Announcement[] }>("/api/announcements");
      setAnnouncements(ann.announcements);
    } catch (e) {
      setModalMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  async function remove(kind: "holiday" | "announcement", id: string) {
    if (!window.confirm("Remove this item?")) return;
    try {
      await del(`/api/${kind === "holiday" ? "holidays" : "announcements"}?id=${id}`);
      if (kind === "holiday") setHolidays((h) => h.filter((x) => x.id !== id));
      else setAnnouncements((a) => a.filter((x) => x.id !== id));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to remove");
    }
  }

  function openLocation(l?: WorkLocation) {
    setModalMsg(null);
    setLocationForm(l
      ? { name: l.name, address: l.address ?? "", state: l.state ?? "", geoLat: l.geoLat != null ? String(l.geoLat) : "", geoLng: l.geoLng != null ? String(l.geoLng) : "", geoFenceRadiusM: l.geoFenceRadiusM }
      : EMPTY_LOCATION);
    setLocationModal({ id: l?.id ?? null });
  }

  function useDeviceLocation() {
    if (!navigator.geolocation) { setModalMsg("This browser cannot share its location"); return; }
    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocationForm((f) => ({ ...f, geoLat: pos.coords.latitude.toFixed(6), geoLng: pos.coords.longitude.toFixed(6) }));
        setLocating(false);
      },
      () => { setModalMsg("Location permission denied — type the coordinates instead"); setLocating(false); },
      { enableHighAccuracy: true, timeout: 15000 },
    );
  }

  async function saveLocation() {
    if (!locationModal) return;
    setModalMsg(null);
    const lat = locationForm.geoLat.trim(), lng = locationForm.geoLng.trim();
    if ((lat === "") !== (lng === "")) { setModalMsg("Enter both latitude and longitude, or leave both empty"); return; }
    if (lat && (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng)))) { setModalMsg("Latitude and longitude must be numbers"); return; }
    const body = {
      name: locationForm.name,
      address: locationForm.address || null,
      // State/UT drives state-wise PT, LWF and minimum wages (same field as Settings → Plants).
      state: locationForm.state || null,
      geoLat: lat ? Number(lat) : null,
      geoLng: lng ? Number(lng) : null,
      geoFenceRadiusM: Math.round(locationForm.geoFenceRadiusM),
    };
    try {
      if (locationModal.id) await patch(`/api/locations?id=${locationModal.id}`, body);
      else await post("/api/locations", body);
      setLocationModal(null);
      const loc = await api<{ locations: WorkLocation[] }>("/api/locations");
      setLocations(loc.locations);
    } catch (e) {
      setModalMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  async function removeLocation(l: WorkLocation) {
    if (!window.confirm(`Delete location "${l.name}"?`)) return;
    try {
      await del(`/api/locations?id=${l.id}`);
      setLocations((all) => all.filter((x) => x.id !== l.id));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to delete");
    }
  }

  function openLeaveType(t?: LeaveTypeRow) {
    setModalMsg(null);
    setLeaveTypeForm(t
      ? { name: t.name, code: t.code, annualQuota: t.annualQuota, accrualPerMonth: t.accrualPerMonth, isCarryForward: t.isCarryForward, maxCarryForward: t.maxCarryForward, isEncashable: t.isEncashable, requiresDocument: t.requiresDocument, isPaid: t.isPaid, sandwichRule: t.sandwichRule ?? false, accrualMode: t.accrualMode ?? "ANNUAL" }
      : EMPTY_LEAVE_TYPE);
    setLeaveTypeModal({ id: t?.id ?? null });
  }

  async function saveLeaveType() {
    if (!leaveTypeModal) return;
    setModalMsg(null);
    try {
      if (leaveTypeModal.id) await patch(`/api/leave/types?id=${leaveTypeModal.id}`, leaveTypeForm);
      else await post("/api/leave/types", leaveTypeForm);
      setLeaveTypeModal(null);
      const lt = await api<{ leaveTypes: LeaveTypeRow[] }>("/api/leave/types");
      setLeaveTypes(lt.leaveTypes);
    } catch (e) {
      setModalMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  async function removeLeaveType(t: LeaveTypeRow) {
    if (!window.confirm(`Delete leave type "${t.name}"?`)) return;
    try {
      await del(`/api/leave/types?id=${t.id}`);
      setLeaveTypes((all) => all.filter((x) => x.id !== t.id));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Failed to delete");
    }
  }

  async function generateDraft() {
    setAiBusy(true);
    setModalMsg(null);
    try {
      const data = await post<{ draft: { title: string; body: string } }>("/api/ai/announcement", {
        points: aiPoints,
        tone: aiTone,
      });
      setAnnounceForm({ title: data.draft.title, body: data.draft.body });
    } catch (e) {
      setModalMsg(e instanceof Error ? e.message : "AI draft failed");
    }
    setAiBusy(false);
  }

  if (loading || !ot || !late || !payroll) return <Spinner />;

  async function updateUser(userId: string, change: { role?: string; isActive?: boolean; resetPassword?: boolean }) {
    try {
      const result = await patch<{ user: AppUser; temporaryPassword?: string }>("/api/users", { userId, ...change });
      setUsers((current) => current.map((user) => user.id === userId ? { ...user, ...result.user } : user));
      if (result.temporaryPassword) setResetLogin({ email: result.user.email, password: result.temporaryPassword });
    } catch (error) {
      setErr(error instanceof Error ? error.message : "Could not update user");
    }
  }

  /**
   * Changes that grant administrator/HR rights, take them away, lock a user
   * out or reset their password ask first. A cancelled role change leaves the
   * select on the stored role (it is controlled by `user.role`).
   */
  function confirmUserChange(user: AppUser, change: { role?: string; isActive?: boolean; resetPassword?: boolean }) {
    const who = user.employee ? `${user.employee.firstName} ${user.employee.lastName} (${user.email})` : user.email;
    let question: string | null = null;
    if (change.role && change.role !== user.role && [change.role, user.role].some((role) => role === "ADMIN" || role === "HR")) {
      question = `Change the role of ${who} from ${user.role} to ${change.role}? ${change.role === "ADMIN" || change.role === "HR" ? "They get access to employee, pay and company data at their next request." : "They lose their current access at their next request."}`;
    } else if (change.isActive === false) {
      question = `Deactivate ${who}? They are signed out and cannot sign in until reactivated.`;
    } else if (change.resetPassword) {
      question = `Reset the password of ${who}? Their sessions end now and they must sign in with a one-time password shown next.`;
    }
    if (question && !window.confirm(question)) return;
    void updateUser(user.id, change);
  }

  const num = (label: string, value: number, onChange: (v: number) => void, step = 1, hint?: string) => (
    <Field label={label} hint={hint}>
      <input type="number" className="input" step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </Field>
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Settings</h1>
          <p className="text-sm text-slate-500">Company profile, org structure and the rule engines behind attendance, OT and payroll</p>
        </div>
        {isAdmin ? (
          <button className="btn-primary" onClick={save} disabled={saving}><Save size={15} /> {saving ? "Saving..." : "Save settings"}</button>
        ) : (
          <p className="rounded-lg bg-slate-100 px-3 py-2 text-xs text-slate-600">Company policy is read-only for your role — only an admin can change it.</p>
        )}
      </div>

      {isEditor && (
        <nav aria-label="More settings" className="flex flex-wrap gap-2">
          <Link href="/settings/plants" className="btn-secondary"><Factory size={15} /> Plants & plant access</Link>
          {isAdmin && <Link href="/settings/approvals" className="btn-secondary"><ListChecks size={15} /> Approval chains</Link>}
          {isAdmin && <Link href="/settings/permissions" className="btn-secondary"><ShieldCheck size={15} /> Role permissions</Link>}
          <Link href="/compliance" className="btn-secondary"><Scale size={15} /> Statutory rules</Link>
          <Link href="/settings/letters" className="btn-secondary"><FileText size={15} /> Letter templates</Link>
          {isAdmin && <Link href="/settings/scheduler" className="btn-secondary"><Timer size={15} /> Scheduled jobs</Link>}
        </nav>
      )}

      {msg && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{msg}</p>}
      {err && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{err}</p>}

      {/* Read-only roles see the policy but cannot type into it (it would be silently lost: there is no Save for them). */}
      <fieldset disabled={!isAdmin} className="min-w-0">
      <Card title="Company">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Company name"><input className="input" value={companyName} onChange={(e) => setCompanyName(e.target.value)} /></Field>
          <Field label="Company timezone" hint="IANA name used for attendance day boundaries"><input className="input" value={timezone} onChange={(e) => setTimezone(e.target.value)} placeholder="Asia/Kolkata" /></Field>
          <Field label="Default week-off day">
            <select className="input" value={weekOffDay} onChange={(e) => setWeekOffDay(Number(e.target.value))}>
              {["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((d, i) => (
                <option key={i} value={i}>{d}</option>
              ))}
            </select>
          </Field>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={enforceGeoFence} onChange={(e) => setEnforceGeoFence(e.target.checked)} /> Reject punches outside an assigned location geo-fence
          </label>
        </div>
      </Card>
      </fieldset>

      <Card title="Attendance lock & punches" subtitle="Month-end attendance sign-off before payroll" action={isEditor ? <Link href="/attendance/lock" className="text-xs font-medium text-brand-700 hover:underline">Open attendance lock</Link> : undefined}>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex items-start gap-2 text-sm text-slate-600">
            <input type="checkbox" className="mt-0.5" checked={attendanceLockRequired} disabled={!isAdmin} onChange={(e) => setAttendanceLockRequired(e.target.checked)} />
            <span>
              Payroll needs a locked attendance month
              <span className="block text-xs text-slate-400">When on, payroll for a month runs only after that month&apos;s attendance is locked for the whole company, or for every plant in the run.</span>
            </span>
          </label>
          <Field label="Duplicate punch window (minutes)" hint="Punches by the same employee closer together than this are marked as duplicates (1–30)">
            <input className="input" type="number" min={1} max={30} step={1} value={duplicatePunchMinutes} disabled={!isAdmin} onChange={(e) => setDuplicatePunchMinutes(Number(e.target.value))} />
          </Field>
        </div>
      </Card>

      {isEditor && (
        <div className="pt-2">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">Organization setup</h2>
          <p className="text-xs text-slate-400">Departments, locations, leave types and holidays — each item is saved as soon as you add it</p>
        </div>
      )}
      {/* ---- Organization: departments & designations ---- */}
      {isEditor && (
        <Card
          title="Departments & designations"
          subtitle="Used across employees, filters and reporting"
          action={
            <div className="flex gap-2">
              <button className="btn-secondary !px-3 !py-1.5" onClick={() => openOrg("DESIGNATION")}><BadgeCheck size={14} /> Add designation</button>
              <button className="btn-primary !px-3 !py-1.5" onClick={() => openOrg("DEPARTMENT")}><Plus size={14} /> Add department</button>
            </div>
          }
        >
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Departments</p>
              {departments.length === 0 ? (
                <EmptyState title="No departments yet" />
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {departments.map((d) => (
                    <span key={d.id} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1 text-xs">
                      <Building2 size={12} className="text-brand-500" />
                      <b>{d.name}</b>
                      <span className="text-slate-400">{d._count.employees} · {d.code}</span>
                      <button onClick={() => openOrg("DEPARTMENT", { id: d.id, name: d.name, code: d.code })} className="rounded p-0.5 text-slate-400 hover:text-slate-700" aria-label={`Edit ${d.name}`}><Pencil size={12} /></button>
                      <button onClick={() => removeOrg("DEPARTMENT", d.id, d.name)} className="rounded p-0.5 text-slate-400 hover:text-red-600" aria-label={`Delete ${d.name}`}><Trash2 size={12} /></button>
                    </span>
                  ))}
                </div>
              )}
            </div>
            <div>
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Designations</p>
              {designations.length === 0 ? (
                <EmptyState title="No designations yet" />
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {designations.map((d) => (
                    <span key={d.id} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-2.5 py-1 text-xs">
                      <b>{d.title}</b>
                      <span className="text-slate-400">L{d.level}</span>
                      <button onClick={() => openOrg("DESIGNATION", { id: d.id, name: d.title, level: d.level })} className="rounded p-0.5 text-slate-400 hover:text-slate-700" aria-label={`Edit ${d.title}`}><Pencil size={12} /></button>
                      <button onClick={() => removeOrg("DESIGNATION", d.id, d.title)} className="rounded p-0.5 text-slate-400 hover:text-red-600" aria-label={`Delete ${d.title}`}><Trash2 size={12} /></button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </Card>
      )}

      {/* ---- Locations ---- */}
      {isEditor && (
        <Card
          title="Locations & geo-fence"
          subtitle="Plants / offices employees are assigned to. With geo-fence enforcement on, mobile check-in must be inside the radius"
          action={
            <button className="btn-primary !px-3 !py-1.5" onClick={() => openLocation()}>
              <MapPin size={14} /> Add location
            </button>
          }
        >
          {!enforceGeoFence && locations.some((l) => l.hasGeoFence) && (
            <p className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700">Geo-fence enforcement is off (Company card) — punches are recorded but not rejected outside the radius.</p>
          )}
          {locations.length === 0 ? (
            <EmptyState title="No locations yet" hint="Add your plant or office, then assign employees to it" />
          ) : (
            <div className="grid gap-2 sm:grid-cols-2">
              {locations.map((l) => (
                <div key={l.id} className="flex items-start justify-between gap-2 rounded-lg border border-slate-100 bg-slate-50 px-3 py-2">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-slate-700">{l.name}{l.state ? <span className="ml-1.5 text-[11px] font-normal text-slate-400">{l.state}</span> : null}</p>
                    {l.address && <p className="truncate text-[11px] text-slate-500">{l.address}</p>}
                    <p className="text-[11px] text-slate-500">
                      {l.hasGeoFence ? `${l.geoLat?.toFixed(4)}, ${l.geoLng?.toFixed(4)} · ${l.geoFenceRadiusM} m radius` : "No coordinates — geo-fence not applied"} · {l.employeeCount} employee{l.employeeCount === 1 ? "" : "s"}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-1">
                    <button onClick={() => openLocation(l)} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label={`Edit ${l.name}`}><Pencil size={14} /></button>
                    <button onClick={() => removeLocation(l)} className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" aria-label={`Delete ${l.name}`}><Trash2 size={14} /></button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      {/* ---- Leave types ---- */}
      {isEditor && (
        <Card
          title="Leave types"
          subtitle="Quota and carry-forward rules used to open each employee's yearly balance"
          action={
            <button className="btn-primary !px-3 !py-1.5" onClick={() => openLeaveType()}>
              <CalendarDays size={14} /> Add leave type
            </button>
          }
        >
          {leaveTypes.length === 0 ? (
            <EmptyState title="No leave types" hint="Add CL / SL / EL so employees can apply for leave" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-slate-500">
                    <th className="py-1.5 pr-3">Type</th><th className="pr-3">Quota / yr</th><th className="pr-3">Accrual / mo</th>
                    <th className="pr-3">Accrual mode</th><th className="pr-3">Sandwich rule</th><th className="pr-3">Carry forward</th><th className="pr-3">Rules</th><th className="pr-3">In use</th><th />
                  </tr>
                </thead>
                <tbody>
                  {leaveTypes.map((t) => (
                    <tr key={t.id} className="border-t border-slate-100">
                      <td className="py-2 pr-3"><span className="font-medium text-slate-700">{t.name}</span> <span className="text-xs text-slate-400">{t.code}</span></td>
                      <td className="pr-3">{t.annualQuota}</td>
                      <td className="pr-3">{t.accrualPerMonth || "—"}</td>
                      <td className="pr-3">{t.accrualMode === "MONTHLY" ? "Monthly" : "Annual"}</td>
                      <td className="pr-3">{t.sandwichRule ? "On" : "Off"}</td>
                      <td className="pr-3">{t.isCarryForward ? `up to ${t.maxCarryForward}` : "No"}</td>
                      <td className="pr-3 text-xs text-slate-500">{[t.isPaid ? "Paid" : "Unpaid", t.isEncashable && "Encashable", t.requiresDocument && "Document needed"].filter(Boolean).join(" · ")}</td>
                      <td className="pr-3 text-xs text-slate-500">{t.requestCount} requests · {t.balanceCount} balances</td>
                      <td className="whitespace-nowrap text-right">
                        <button onClick={() => openLeaveType(t)} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label={`Edit ${t.name}`}><Pencil size={14} /></button>
                        <button onClick={() => removeLeaveType(t)} className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" aria-label={`Delete ${t.name}`}><Trash2 size={14} /></button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="mt-2 text-[11px] text-slate-500">Changes apply to balances opened after the change; existing balances keep their values.</p>
        </Card>
      )}

      {/* ---- Holidays ---- */}
      {isEditor && (
        <Card
          title="Holiday calendar"
          subtitle="Holidays feed the OT engine's holiday multiplier and the dashboard"
          action={
            <div className="flex items-center gap-2">
              <select className="input !w-24 !py-1.5" aria-label="Holiday year" value={holidayYear} onChange={(e) => loadHolidays(Number(e.target.value))}>
                {[holidayYear - 1, holidayYear, holidayYear + 1].map((y) => <option key={y} value={y}>{y}</option>)}
              </select>
              <button className="btn-primary !px-3 !py-1.5" onClick={() => { setModalMsg(null); setHolidayEditId(null); setHolidayForm({ name: "", date: "", isPaid: true }); setHolidayOpen(true); }}>
                <Cake size={14} /> Add holiday
              </button>
            </div>
          }
        >
          {holidays.length === 0 ? (
            <EmptyState title={`No holidays configured for ${holidayYear}`} hint="Add company holidays so OT is paid at the holiday rate" />
          ) : (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {holidays.map((h) => (
                <div key={h.id} className="flex items-center justify-between rounded-lg border border-slate-100 bg-slate-50 px-3 py-2">
                  <div>
                    <p className="text-sm font-medium text-slate-700">{h.name}</p>
                    <p className="text-[11px] text-slate-500">{fmtDate(h.date)} · {h.isPaid ? "paid" : "unpaid"}{h.region ? ` · ${h.region}` : ""}</p>
                  </div>
                  <div className="flex gap-0.5">
                    <button onClick={() => { setModalMsg(null); setHolidayEditId(h.id); setHolidayForm({ name: h.name, date: String(h.date).slice(0, 10), isPaid: h.isPaid }); setHolidayOpen(true); }} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label={`Edit ${h.name}`}>
                      <Pencil size={14} />
                    </button>
                    <button onClick={() => remove("holiday", h.id)} className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" aria-label={`Remove ${h.name}`}>
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      <div className="pt-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-slate-500">Rules & policies</h2>
        <p className="text-xs text-slate-400">Overtime, late-arrival, payroll and billing rules — saved with the Save settings button</p>
      </div>
      <nav id="settings-sections" className="flex scroll-mt-20 gap-2" aria-label="Settings section">
        <button className={section === "rules" ? "btn-primary" : "btn-secondary"} onClick={() => setSection("rules")}>Rule engines</button>
        {canManageDevices && <button className={section === "devices" ? "btn-primary" : "btn-secondary"} onClick={() => setSection("devices")}>Face attendance & devices</button>}
        {canManagePins && <button className={section === "terminal" ? "btn-primary" : "btn-secondary"} onClick={() => setSection("terminal")}>Attendance terminal</button>}
      </nav>
      {section === "devices" ? <BiometricsPanel canManage={isAdmin} /> : section === "terminal" ? <>
        <Card title="Shared attendance terminal" subtitle="Install this app on the office phone/tablet kept at the door — no smartphone needed by employees.">
          <div className="flex flex-wrap items-center gap-3 text-sm text-slate-600">
            <a className="btn-primary" href="/attendance-app" target="_blank" rel="noreferrer">Open the terminal app</a>
            <p className="text-xs text-slate-500">
              Employees punch with <b>employee code + PIN</b>; the face kiosk (<a className="underline" href="/clock" target="_blank" rel="noreferrer">/clock</a>) stays available on the same device.
              On the phone choose “Add to Home screen” to install it.
            </p>
          </div>
        </Card>
        <TerminalPinsPanel canManage={isEditor} />
      </> : <>

      {/* Rule cards are read-only for roles that cannot save them. */}
      <fieldset disabled={!isAdmin} className="min-w-0 space-y-5">
      <Card title="Overtime engine" subtitle="Applies to every punch beyond the shift — the manufacturing-grade OT engine">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={ot.enabled} onChange={(e) => setOt({ ...ot, enabled: e.target.checked })} /> Overtime enabled
          </label>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={ot.autoDetectFromAttendance} onChange={(e) => setOt({ ...ot, autoDetectFromAttendance: e.target.checked })} /> Auto-detect from punches
          </label>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={ot.requirePreApproval} onChange={(e) => setOt({ ...ot, requirePreApproval: e.target.checked })} /> Require pre-approval
          </label>
          {num("Weekday multiplier", ot.weekdayMultiplier, (v) => setOt({ ...ot, weekdayMultiplier: v }), 0.1, "1.5 = time-and-a-half")}
          {num("Week-off multiplier", ot.weekOffMultiplier, (v) => setOt({ ...ot, weekOffMultiplier: v }), 0.1)}
          {num("Holiday multiplier", ot.holidayMultiplier, (v) => setOt({ ...ot, holidayMultiplier: v }), 0.1)}
          {num("Night-shift extra", ot.nightShiftExtra, (v) => setOt({ ...ot, nightShiftExtra: v }), 0.05, "added to weekday multiplier")}
          {num("Min OT block (minutes)", ot.minMinutesPerBlock, (v) => setOt({ ...ot, minMinutesPerBlock: v }), 5, "OT below this is discarded")}
          {num("Rounding (minutes)", ot.roundingMinutes, (v) => setOt({ ...ot, roundingMinutes: v }), 5)}
          {num("Daily cap (hours)", ot.dailyCapHours, (v) => setOt({ ...ot, dailyCapHours: v }))}
          {num("Weekly cap (hours)", ot.weeklyCapHours, (v) => setOt({ ...ot, weeklyCapHours: v }))}
          {num("Monthly cap (hours)", ot.monthlyCapHours, (v) => setOt({ ...ot, monthlyCapHours: v }))}
        </div>
      </Card>

      <Card title="Late-arrival engine" subtitle="Grace period, late marks, auto half-day and deduction policy">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {num("Grace period (minutes)", late.graceMinutes, (v) => setLate({ ...late, graceMinutes: v }), 1, "no penalty within grace")}
          {num("Late marks per half-day LOP", late.lateMarksBeforeHalfDay, (v) => setLate({ ...late, lateMarksBeforeHalfDay: v }), 1, "One half-day for every N marks; 0 disables")}
          <Field label="Deduction type">
            <select className="input" value={late.deductionType} onChange={(e) => setLate({ ...late, deductionType: e.target.value })}>
              {["NONE", "PER_MINUTE", "LATE_MARK", "HALF_DAY"].map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </Field>
          {num("Per-minute amount", late.perMinuteAmount, (v) => setLate({ ...late, perMinuteAmount: v }), 1)}
          {num("Per late-mark amount", late.lateMarkAmount, (v) => setLate({ ...late, lateMarkAmount: v }), 10)}
          {num("Escalate after N marks", late.escalationAfterCount, (v) => setLate({ ...late, escalationAfterCount: v }), 1, "HR notification threshold")}
          {num("Minimum minutes for a half day", late.minHalfDayMinutes ?? 120, (v) => setLate({ ...late, minHalfDayMinutes: Math.max(0, Math.round(v)) }), 15, "Less worked time than this marks the day absent for HR review, not a paid half day")}
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={late.allowRegularization} onChange={(e) => setLate({ ...late, allowRegularization: e.target.checked })} /> Allow regularization requests
          </label>
        </div>
      </Card>


      <Card title="Payroll engine" subtitle="Monthly rates and statutory policy used by every new payroll run">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {num("Working days per month", payroll.workingDaysPerMonth, (v) => setPayroll({ ...payroll, workingDaysPerMonth: v }), 1)}
          {num("Hours per day", payroll.hoursPerDay, (v) => setPayroll({ ...payroll, hoursPerDay: v }), 0.5)}
          <fieldset disabled={indianEntity} className="contents">
          <Field label="Statutory preset"><select className="input" value={payroll.countryPreset} onChange={(e) => setPayroll({ ...payroll, countryPreset: e.target.value as PayrollRules["countryPreset"] })}><option value="IN">India</option><option value="NONE">None / global</option></select></Field>
          {num("PF wage ceiling", payroll.pfWageCeiling, (v) => setPayroll({ ...payroll, pfWageCeiling: v }), 100)}
          {num("Employee PF rate (%)", payroll.pfEmployeeRate, (v) => setPayroll({ ...payroll, pfEmployeeRate: v }), 0.1)}
          {num("ESI gross ceiling", payroll.esiGrossCeiling, (v) => setPayroll({ ...payroll, esiGrossCeiling: v }), 100)}
          {num("Employee ESI rate (%)", payroll.esiEmployeeRate, (v) => setPayroll({ ...payroll, esiEmployeeRate: v }), 0.05)}
          {num("Standard deduction", payroll.standardDeduction, (v) => setPayroll({ ...payroll, standardDeduction: v }), 1000)}
          </fieldset>
          <Field label="Deduction limit (% of wages)" hint="Optional deductions (benefits, canteen, fines, advance recovery) above this share of the month's wages are carried to the next month with a warning; statutory deductions are never held back. 1-100, default 50.">
            <input
              type="number" className="input" min={1} max={100} step={1} aria-label="Deduction limit (% of wages)"
              value={payroll.maxDeductionPercent ?? DEFAULT_MAX_DEDUCTION_PERCENT}
              onChange={(e) => setPayroll({ ...payroll, maxDeductionPercent: Math.min(100, Math.max(1, Math.round(Number(e.target.value) || DEFAULT_MAX_DEDUCTION_PERCENT))) })}
            />
          </Field>
        </div>
        <label className="mt-3 flex items-start gap-2 text-sm text-slate-600">
          <input type="checkbox" className="mt-0.5" checked={payroll.minWage?.block === true} disabled={!isAdmin} onChange={(e) => setPayroll({ ...payroll, minWage: { block: e.target.checked } })} />
          <span>
            Block payroll when a payslip is below the minimum wage
            <span className="block text-xs text-slate-400">When on, a payroll calculation with any payslip below the applicable minimum wage fails, and the run cannot be approved, until pay or the minimum-wage masters are corrected. When off, such payslips are only flagged with a warning. Pay is never raised automatically either way.</span>
          </span>
        </label>
        <p className="mt-3 text-xs text-slate-500">Indian statutory terms are read-only here. Verify rates and eligibility against applicable notifications before payment. Defaults are estimates, not a compliance certification.</p>
      </Card>
      </fieldset>

      {/* ---- Billing & Tally ERP ---- (saved with company settings: admin only) */}
      {isAdmin && (
        <Card
          title="Billing & Tally ERP"
          subtitle="Company identity for GST invoices, plus the Tally XML server and ledger names used by the sync"
        >
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Field label="Company GSTIN" hint="printed on invoices and exported to Tally">
              <input className="input" value={billing.companyGstin ?? ""} onChange={(e) => setBilling({ ...billing, companyGstin: e.target.value.toUpperCase() })} placeholder="27ABCDE1234F1Z5" maxLength={15} />
            </Field>
            <Field label="Company state code" hint="2-digit GST state code (27 = Maharashtra)">
              <input className="input" value={billing.companyStateCode ?? ""} onChange={(e) => setBilling({ ...billing, companyStateCode: e.target.value.replace(/\D/g, "").slice(0, 2) })} placeholder="27" maxLength={2} />
            </Field>
            <Field label="Invoice prefix" hint="PREFIX-FY-0001 numbering">
              <input className="input" value={billing.invoicePrefix ?? ""} onChange={(e) => setBilling({ ...billing, invoicePrefix: e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, "") })} placeholder="INV" maxLength={10} />
            </Field>
            <Field label="Company address" hint="invoice PDF header">
              <input className="input" value={billing.companyAddress ?? ""} onChange={(e) => setBilling({ ...billing, companyAddress: e.target.value })} placeholder="Plot 14, MIDC Phase 2, Pune 411026" />
            </Field>
            <Field label="Bank details" hint="printed on the invoice PDF">
              <input className="input" value={billing.companyBank ?? ""} onChange={(e) => setBilling({ ...billing, companyBank: e.target.value })} placeholder="HDFC a/c 50100xxxx21, IFSC HDFC0001234" />
            </Field>
            <Field label="Tally endpoint" hint="XML/HTTP server: http://localhost:9000 or a LAN IP">
              <input className="input" value={billing.tallyEndpoint ?? ""} onChange={(e) => setBilling({ ...billing, tallyEndpoint: e.target.value })} placeholder="http://localhost:9000" />
            </Field>
            <Field label="Tally version">
              <select className="input" value={billing.tallyVersion ?? "prime2.1"} onChange={(e) => setBilling({ ...billing, tallyVersion: e.target.value as Billing["tallyVersion"] })}>
                <option value="prime2.1">Tally Prime 2.1</option>
                <option value="prime2.0">Tally Prime 2.0</option>
                <option value="erp9">Tally.ERP 9</option>
              </select>
            </Field>
            <Field label="Tally company" hint="exact name; leave blank when only one company is open">
              <input className="input" value={billing.tallyCompany ?? ""} onChange={(e) => setBilling({ ...billing, tallyCompany: e.target.value })} placeholder="e.g. Nypun Industries Demo Pvt Ltd" />
            </Field>
            <Field label="Tally Educational mode" hint="for unlicensed Tally; the real invoice date goes into the narration">
              <label className="flex min-h-[38px] items-center gap-2 rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-700">
                <input type="checkbox" checked={billing.tallyEducationMode === true} onChange={(e) => setBilling({ ...billing, tallyEducationMode: e.target.checked })} />
                Post vouchers on 1 / 2 / 31
              </label>
            </Field>
            <Field label="Sales ledger" hint="created in Tally by “Push masters” if missing">
              <input className="input" value={billing.salesLedger ?? ""} onChange={(e) => setBilling({ ...billing, salesLedger: e.target.value })} placeholder="Sales" />
            </Field>
            <Field label="Round-off ledger">
              <input className="input" value={billing.roundOffLedger ?? ""} onChange={(e) => setBilling({ ...billing, roundOffLedger: e.target.value })} placeholder="Round Off" />
            </Field>
            <Field label="Tax ledgers" hint="CGST / SGST / IGST ledger names in Tally">
              <div className="grid grid-cols-3 gap-1.5">
                <input aria-label="CGST ledger" className="input" value={billing.cgstLedger ?? ""} onChange={(e) => setBilling({ ...billing, cgstLedger: e.target.value })} placeholder="CGST" />
                <input aria-label="SGST ledger" className="input" value={billing.sgstLedger ?? ""} onChange={(e) => setBilling({ ...billing, sgstLedger: e.target.value })} placeholder="SGST" />
                <input aria-label="IGST ledger" className="input" value={billing.igstLedger ?? ""} onChange={(e) => setBilling({ ...billing, igstLedger: e.target.value })} placeholder="IGST" />
              </div>
            </Field>
            <Field label="Default GST rate">
              <select className="input" value={billing.defaultGstRate ?? 18} onChange={(e) => setBilling({ ...billing, defaultGstRate: Number(e.target.value) as Billing["defaultGstRate"] })}>
                {ALLOWED_GST_RATES.map((r) => <option key={r} value={r}>{r}%{LEGACY_GST_RATES.includes(r as 12 | 28) ? " (old slab)" : ""}</option>)}
              </select>
            </Field>
            <Field label="Invoice terms" hint="footer of the invoice PDF">
              <input className="input" value={billing.termsText ?? ""} onChange={(e) => setBilling({ ...billing, termsText: e.target.value })} placeholder="Payment due within 15 days." />
            </Field>
          </div>
          <p className="mt-3 rounded-md bg-slate-50 px-3 py-2 text-[11px] leading-relaxed text-slate-500">
            Tally sync is restricted to private LAN addresses (loopback / RFC1918) on the configured port, so the HRMS server cannot be
            tricked into calling internal cloud services. After each push, confirm the import result inside Tally — an HTTP 200 alone does
            not prove the voucher landed. Pushing the same voucher twice creates duplicates; synced invoices are stamped and skipped.
          </p>
        </Card>
      )}


      {isAdmin && (
        <Card title="User access" subtitle="Roles and account status are re-checked on every request">
          <div className="divide-y divide-slate-100">
            {users.map((user) => (
              <div key={user.id} className="flex flex-wrap items-center gap-3 py-2.5 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-slate-700">{user.employee ? `${user.employee.firstName} ${user.employee.lastName}` : user.email}</p>
                  <p className="text-xs text-slate-400">{user.email}{user.mustChangePassword ? " · password change required" : ""}</p>
                </div>
                {user.role === "CONTRACTOR" ? (
                  // Provider logins are managed from Contractors → Provider logins.
                  <span className="w-36 text-xs text-slate-500">Labour provider</span>
                ) : (
                  <select aria-label={`Role of ${user.email}`} className="input !w-36" value={user.role} onChange={(e) => confirmUserChange(user, { role: e.target.value })}>
                    {["ADMIN", "HR", "MANAGER", "EMPLOYEE"].map((role) => <option key={role}>{role}</option>)}
                  </select>
                )}
                <label className="flex items-center gap-1.5 text-xs text-slate-600"><input type="checkbox" checked={user.isActive} onChange={(e) => confirmUserChange(user, { isActive: e.target.checked })} /> Active</label>
                <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => confirmUserChange(user, { resetPassword: true })}>Reset password</button>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* ---- Announcements ---- */}
      {isEditor && (
        <Card
          title="Announcements"
          subtitle="Broadcast to every dashboard"
          action={
            <button className="btn-primary !px-3 !py-1.5" onClick={() => { setAnnounceForm({ title: "", body: "" }); setAnnounceOpen(true); }}>
              <Megaphone size={14} /> New announcement
            </button>
          }
        >
          {announcements.length === 0 ? (
            <EmptyState title="No announcements yet" hint="Published announcements appear on all dashboards" />
          ) : (
            <div className="space-y-2">
              {announcements.map((a) => (
                <div key={a.id} className="flex items-start justify-between gap-3 rounded-lg border border-slate-100 bg-slate-50 px-3 py-2.5">
                  <div>
                    <p className="text-sm font-medium text-slate-700">{a.title}</p>
                    <p className="text-xs text-slate-500">{a.body}</p>
                    <p className="mt-0.5 text-[10px] text-slate-400">{fmtInstantDate(a.publishedAt)}</p>
                  </div>
                  <button onClick={() => remove("announcement", a.id)} className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" aria-label={`Remove ${a.title}`}>
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      </>}

      {/* Modals live outside the section switch: the org-setup buttons above
          the tabs open them from any section. */}
      {/* Dept / designation modal */}
      <Modal open={!!orgModal} onClose={() => setOrgModal(null)} title={`${orgEditId ? "Edit" : "Add"} ${orgModal === "DEPARTMENT" ? "department" : "designation"}`}>
        <div className="space-y-3">
          <Field label={orgModal === "DEPARTMENT" ? "Department name" : "Designation title"}>
            <input className="input" value={orgForm.name} onChange={(e) => setOrgForm({ ...orgForm, name: e.target.value })} placeholder={orgModal === "DEPARTMENT" ? "Production" : "Plant Manager"} />
          </Field>
          {orgModal === "DEPARTMENT" ? (
            <Field label="Code" hint="Short code shown in filters (e.g. PROD)">
              <input className="input" value={orgForm.code} onChange={(e) => setOrgForm({ ...orgForm, code: e.target.value })} />
            </Field>
          ) : (
            <Field label="Level" hint="1 = topmost rank">
              <input type="number" min={1} className="input" value={orgForm.level} onChange={(e) => setOrgForm({ ...orgForm, level: Number(e.target.value) })} />
            </Field>
          )}
          {modalMsg && <p className="text-xs text-red-600">{modalMsg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setOrgModal(null)}>Cancel</button>
            <button className="btn-primary" onClick={createOrg} disabled={orgForm.name.length < 2}>{orgEditId ? "Save" : "Create"}</button>
          </div>
        </div>
      </Modal>

      {/* Location modal */}
      <Modal open={!!locationModal} onClose={() => setLocationModal(null)} title={locationModal?.id ? "Edit location" : "Add location"}>
        <div className="space-y-3">
          <Field label="Location name"><input className="input" value={locationForm.name} onChange={(e) => setLocationForm({ ...locationForm, name: e.target.value })} placeholder="Pune Plant" /></Field>
          <Field label="Address"><input className="input" value={locationForm.address} onChange={(e) => setLocationForm({ ...locationForm, address: e.target.value })} placeholder="MIDC Bhosari, Pune" /></Field>
          <Field label="State / UT" hint="Drives state-wise PT, LWF and minimum wages">
            <select className="input" value={locationForm.state} onChange={(e) => setLocationForm({ ...locationForm, state: e.target.value })}>
              <option value="">Not set</option>
              {states.map((s) => <option key={s.code} value={s.code}>{s.code} · {s.name}</option>)}
            </select>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Latitude"><input className="input" inputMode="decimal" value={locationForm.geoLat} onChange={(e) => setLocationForm({ ...locationForm, geoLat: e.target.value })} placeholder="18.6298" /></Field>
            <Field label="Longitude"><input className="input" inputMode="decimal" value={locationForm.geoLng} onChange={(e) => setLocationForm({ ...locationForm, geoLng: e.target.value })} placeholder="73.7997" /></Field>
          </div>
          <button type="button" className="btn-secondary !py-1.5 text-xs" onClick={useDeviceLocation} disabled={locating}>
            <LocateFixed size={14} /> {locating ? "Locating..." : "Use this device's location"}
          </button>
          <Field label="Geo-fence radius (metres)" hint="25 – 5000 m. Check-ins further than this from the coordinates are rejected when enforcement is on">
            <input type="number" min={25} max={5000} className="input" value={locationForm.geoFenceRadiusM} onChange={(e) => setLocationForm({ ...locationForm, geoFenceRadiusM: Number(e.target.value) })} />
          </Field>
          {modalMsg && <p className="text-xs text-red-600">{modalMsg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setLocationModal(null)}>Cancel</button>
            <button className="btn-primary" onClick={saveLocation} disabled={locationForm.name.trim().length < 2}>{locationModal?.id ? "Save" : "Add"}</button>
          </div>
        </div>
      </Modal>

      {/* Leave type modal */}
      <Modal open={!!leaveTypeModal} onClose={() => setLeaveTypeModal(null)} title={leaveTypeModal?.id ? "Edit leave type" : "Add leave type"}>
        <div className="space-y-3">
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2"><Field label="Name"><input className="input" value={leaveTypeForm.name} onChange={(e) => setLeaveTypeForm({ ...leaveTypeForm, name: e.target.value })} placeholder="Casual Leave" /></Field></div>
            <Field label="Code"><input className="input uppercase" value={leaveTypeForm.code} onChange={(e) => setLeaveTypeForm({ ...leaveTypeForm, code: e.target.value })} placeholder="CL" /></Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Annual quota (days)"><input type="number" min={0} step={0.5} className="input" value={leaveTypeForm.annualQuota} onChange={(e) => setLeaveTypeForm({ ...leaveTypeForm, annualQuota: Number(e.target.value) })} /></Field>
            <Field label="Accrual per month" hint={leaveTypeForm.accrualMode === "MONTHLY" ? "Days credited for each completed month (required)" : "Used to prorate the quota for employees who join mid-year. 0 = full quota"}><input type="number" min={0} step={0.25} className="input" aria-label="Accrual per month" value={leaveTypeForm.accrualPerMonth} onChange={(e) => setLeaveTypeForm({ ...leaveTypeForm, accrualPerMonth: Number(e.target.value) })} /></Field>
          </div>
          <Field label="Accrual mode" hint={leaveTypeForm.accrualMode === "MONTHLY" ? "The accrual per month is credited as each month of the year completes (the joining month counts), up to the annual quota." : "The year's quota is available from 1 January (prorated for mid-year joiners)."}>
            <select className="input" aria-label="Accrual mode" value={leaveTypeForm.accrualMode} onChange={(e) => setLeaveTypeForm({ ...leaveTypeForm, accrualMode: e.target.value === "MONTHLY" ? "MONTHLY" : "ANNUAL" })}>
              <option value="ANNUAL">Annual: full quota up front</option>
              <option value="MONTHLY">Monthly: credited month by month</option>
            </select>
          </Field>
          <label className="flex items-start gap-2 text-sm text-slate-600">
            <input type="checkbox" className="mt-0.5" aria-label="Sandwich rule" checked={leaveTypeForm.sandwichRule} onChange={(e) => setLeaveTypeForm({ ...leaveTypeForm, sandwichRule: e.target.checked })} />
            <span>Sandwich rule<span className="block text-[11px] text-slate-400">Week-offs and holidays that fall between two leave days of the same request are counted as leave days. Off by default.</span></span>
          </label>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={leaveTypeForm.isCarryForward} onChange={(e) => setLeaveTypeForm({ ...leaveTypeForm, isCarryForward: e.target.checked })} /> Unused days carry forward to next year
          </label>
          {leaveTypeForm.isCarryForward && (
            <Field label="Maximum days carried forward" hint="0 = no limit"><input type="number" min={0} className="input" value={leaveTypeForm.maxCarryForward} onChange={(e) => setLeaveTypeForm({ ...leaveTypeForm, maxCarryForward: Number(e.target.value) })} /></Field>
          )}
          <div className="grid gap-1.5 sm:grid-cols-3">
            <label className="flex items-center gap-2 text-sm text-slate-600"><input type="checkbox" checked={leaveTypeForm.isPaid} onChange={(e) => setLeaveTypeForm({ ...leaveTypeForm, isPaid: e.target.checked })} /> Paid leave</label>
            <label className="flex items-center gap-2 text-sm text-slate-600"><input type="checkbox" checked={leaveTypeForm.isEncashable} onChange={(e) => setLeaveTypeForm({ ...leaveTypeForm, isEncashable: e.target.checked })} /> Encashable</label>
            <label className="flex items-center gap-2 text-sm text-slate-600"><input type="checkbox" checked={leaveTypeForm.requiresDocument} onChange={(e) => setLeaveTypeForm({ ...leaveTypeForm, requiresDocument: e.target.checked })} /> Needs document</label>
          </div>
          <p className="text-[11px] text-slate-500">Unpaid leave is deducted as loss-of-pay in payroll.</p>
          {modalMsg && <p className="text-xs text-red-600">{modalMsg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setLeaveTypeModal(null)}>Cancel</button>
            <button className="btn-primary" onClick={saveLeaveType} disabled={leaveTypeForm.name.trim().length < 2 || !leaveTypeForm.code.trim()}>{leaveTypeModal?.id ? "Save" : "Add"}</button>
          </div>
        </div>
      </Modal>

      {/* Holiday modal */}
      <Modal open={holidayOpen} onClose={() => setHolidayOpen(false)} title={holidayEditId ? "Edit holiday" : "Add holiday"}>
        <div className="space-y-3">
          <Field label="Name"><input className="input" value={holidayForm.name} onChange={(e) => setHolidayForm({ ...holidayForm, name: e.target.value })} placeholder="Independence Day" /></Field>
          <Field label="Date"><input type="date" className="input" value={holidayForm.date} onChange={(e) => setHolidayForm({ ...holidayForm, date: e.target.value })} /></Field>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={holidayForm.isPaid} onChange={(e) => setHolidayForm({ ...holidayForm, isPaid: e.target.checked })} /> Paid holiday
          </label>
          {modalMsg && <p className="text-xs text-red-600">{modalMsg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setHolidayOpen(false)}>Cancel</button>
            <button className="btn-primary" onClick={createHoliday} disabled={!holidayForm.name || !holidayForm.date}>{holidayEditId ? "Save" : "Add"}</button>
          </div>
        </div>
      </Modal>

      {/* Announcement modal */}
      <Modal open={announceOpen} onClose={() => setAnnounceOpen(false)} title="New announcement">
        <div className="space-y-3">
          {/* AI draft helper — fills the fields below; publishing stays manual */}
          <div className="rounded-xl border border-brand-100 bg-brand-50/60 p-3">
            <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-brand-700">
              <Sparkles size={13} /> Draft with Nypun AI
            </p>
            <textarea
              className="input !bg-white text-xs"
              rows={2}
              value={aiPoints}
              onChange={(e) => setAiPoints(e.target.value)}
              placeholder="Key points, e.g. Office closed 20–22 Oct for Diwali; on-call roster on Slack; enjoy the break!"
              maxLength={800}
              aria-label="Key points for AI announcement draft"
            />
            <div className="mt-2 flex items-center gap-2">
              <select className="input !w-32 !py-1.5 text-xs" value={aiTone} onChange={(e) => setAiTone(e.target.value)} aria-label="Announcement tone">
                <option value="formal">Formal</option>
                <option value="friendly">Friendly</option>
                <option value="urgent">Urgent</option>
                <option value="celebratory">Celebratory</option>
              </select>
              <button className="btn-primary !px-3 !py-1.5 text-xs" onClick={generateDraft} disabled={aiBusy || aiPoints.trim().length < 10}>
                {aiBusy ? "Writing…" : "Generate draft"}
              </button>
              <span className="text-[10px] text-slate-400">fills the fields below — you stay in control</span>
            </div>
          </div>
          <Field label="Title"><input className="input" value={announceForm.title} onChange={(e) => setAnnounceForm({ ...announceForm, title: e.target.value })} placeholder="Diwali break: 20–22 Oct" /></Field>
          <Field label="Body"><textarea className="input" rows={4} value={announceForm.body} onChange={(e) => setAnnounceForm({ ...announceForm, body: e.target.value })} placeholder="Share details your team should know..." /></Field>
          {modalMsg && <p className="text-xs text-red-600">{modalMsg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setAnnounceOpen(false)}>Cancel</button>
            <button className="btn-primary" onClick={createAnnouncement} disabled={announceForm.title.length < 2 || announceForm.body.length < 2}>Publish</button>
          </div>
        </div>
      </Modal>

      <Modal open={!!resetLogin} onClose={() => setResetLogin(null)} title="Password reset">
        {resetLogin && (
          <div className="space-y-3 text-sm">
            <p className="text-slate-600">Give this one-time password to the user. It is shown <b>only once</b>; existing sessions were signed out and a new password is required at next sign-in.</p>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <p className="text-xs text-slate-500">{resetLogin.email}</p>
              <p className="mt-1 flex items-center gap-2 font-mono text-base font-semibold text-slate-900"><KeyRound size={15} className="text-brand-600" /> {resetLogin.password}</p>
            </div>
            <div className="flex justify-end"><button className="btn-primary" onClick={() => setResetLogin(null)}>Done</button></div>
          </div>
        )}
      </Modal>
    </div>
  );
}
