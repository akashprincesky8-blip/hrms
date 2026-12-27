"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { UserPlus, Pencil, Search, Eye, UserMinus, Download, KeyRound, Copy } from "lucide-react";
import { api, post, patch, downloadCsv } from "@/lib/client";
import { Card, Badge, Spinner, Modal, Field, EmptyState, statusTone, toast } from "@/components/ui";
import { fmtDate, fmtMoney, todayISO } from "@/lib/utils";
import { LIFECYCLE_OPTIONS, lifecycleTone } from "../separations/tone";
import { SKILL_CATEGORIES, SKILL_LABELS } from "@/lib/statutory-rules";

const skillLabel = (value: string | null | undefined) => (value && value in SKILL_LABELS ? SKILL_LABELS[value as keyof typeof SKILL_LABELS] : null);

interface Employee {
  id: string;
  employeeCode: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
  employmentType: string;
  status: string;
  /** Live, Notice, Resigned, Relieved, Left, Absconding, Terminated or Retired (src/lib/lifecycle.ts). */
  lifecycle?: string;
  baseSalary: string;
  dateOfJoining: string;
  department?: { id: string; name: string } | null;
  designation?: { id: string; title: string } | null;
  location?: { id: string; name: string } | null;
  defaultShift?: { id: string; name: string } | null;
  user?: { role: string; email: string } | null;
  /** Minimum-wage skill category (UNSKILLED, SEMI_SKILLED, ...); null = not classified. */
  skillCategory?: string | null;
  /** Statutory applicability (sent to ADMIN/HR only). */
  pfApplicable?: boolean;
  epsEligible?: boolean;
  higherPensionOpted?: boolean;
  ptExempt?: boolean;
}

interface EmployeeDetail extends Employee {
  gender?: string | null;
  dateOfBirth?: string | null;
  manager?: { firstName: string; lastName: string } | null;
  bankName?: string | null;
  bankAccount?: string | null;
  bankIfsc?: string | null;
  panNumber?: string | null;
  uanNumber?: string | null;
  pfNumber?: string | null;
  esiNumber?: string | null;
  salary?: { structure: { name: string }; basicAmount: string } | null;
  noticePeriodDays?: number | null;
  probationEndsOn?: string | null;
  confirmedOn?: string | null;
  statusHistory?: { id: string; fromStatus: string | null; toStatus: string; lifecycle: string; effectiveOn: string; reason: string | null }[];
  separations?: { id: string; type: string; stage: string; requestedOn: string; expectedLastDay: string | null; actualLastDay: string | null; noticeDays: number; noticeWaivedDays: number; noticeShortfallDays: number }[];
}

interface Dept { id: string; name: string; _count: { employees: number } }
interface Designation { id: string; title: string; level: number }
interface ShiftType { id: string; name: string }
interface Location { id: string; name: string }
interface ManagerOption { id: string; employeeCode: string; firstName: string; lastName: string }

const EMPTY = {
  firstName: "", lastName: "", email: "", phone: "", employeeCode: "", dateOfJoining: "",
  departmentId: "", designationId: "", locationId: "", defaultShiftId: "",
  employmentType: "PERMANENT", baseSalary: 0, skillCategory: "", createLogin: true,
  // Statutory applicability: PF and EPS apply, no higher pension, PT applies.
  pfApplicable: true, epsEligible: true, higherPensionOpted: false, ptExempt: false,
};
const STATUTORY_FLAGS = [
  ["pfApplicable", "PF applies", "Uncheck only when PF does not apply to this employee"],
  ["epsEligible", "EPS (pension) applies", "Uncheck only when this employee is not eligible for the pension scheme"],
  ["higherPensionOpted", "Higher pension opted", "Tick when the employee has opted for higher pension"],
  ["ptExempt", "Exempt from professional tax", "Tick only when professional tax does not apply to this employee"],
] as const;
// Edited only from the Edit dialog (the list does not carry them).
const EMPTY_EXTRA = {
  managerId: "", gender: "", dateOfBirth: "",
  bankName: "", bankAccount: "", bankIfsc: "", panNumber: "", uanNumber: "", pfNumber: "", esiNumber: "",
  noticePeriodDays: "", probationEndsOn: "", confirmedOn: "",
};
type Extra = typeof EMPTY_EXTRA;

const STATUSES = ["ACTIVE", "ON_LEAVE", "SUSPENDED", "EXITED"];
// The list filter: "" (the API default) is everyone still employed.
const STATUS_FILTERS = [["", "Current staff"], ...STATUSES.map((s) => [s, s]), ["ALL", "All, incl. exited"]] as const;

export default function EmployeesPage() {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [departments, setDepartments] = useState<Dept[]>([]);
  const [designations, setDesignations] = useState<Designation[]>([]);
  const [shifts, setShifts] = useState<ShiftType[]>([]);
  const [locations, setLocations] = useState<Location[]>([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState("");
  const [deptFilter, setDeptFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [lifecycleFilter, setLifecycleFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [editEmp, setEditEmp] = useState<Employee | null>(null);
  const [managerOptions, setManagerOptions] = useState<ManagerOption[]>([]);
  const [exiting, setExiting] = useState<Employee | null>(null);
  const [lastDay, setLastDay] = useState("");
  const [exitMsg, setExitMsg] = useState<string | null>(null);
  const [detail, setDetail] = useState<EmployeeDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const detailRequest = useRef(0);
  const [canEdit,setCanEdit] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [viewerEmail, setViewerEmail] = useState("");
  const [extra, setExtra] = useState<Extra>(EMPTY_EXTRA);
  const [original, setOriginal] = useState<Record<string, unknown>>({});
  const [newLogin, setNewLogin] = useState<{ email: string; password: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [editStatus, setEditStatus] = useState("ACTIVE");
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (q) params.set("q", q);
      if (deptFilter) params.set("departmentId", deptFilter);
      if (statusFilter) params.set("status", statusFilter);
      if (lifecycleFilter) params.set("lifecycle", lifecycleFilter);
      // The API is paginated (max 200/page); walk all pages so large
      // directories still load completely.
      const all: Employee[] = [];
      let page = 1;
      for (;;) {
        params.set("page", String(page));
        params.set("pageSize", "200");
        const data = await api<{ employees: Employee[]; pagination?: { total: number; totalPages: number } }>(`/api/employees?${params}`);
        all.push(...data.employees);
        if (!data.pagination || page >= data.pagination.totalPages) break;
        page++;
      }
      setEmployees(all);
      const meta = await api<{ departments: Dept[]; designations: Designation[] }>("/api/departments");
      setDepartments(meta.departments);
      setDesignations(meta.designations);
      const shiftData = await api<{ shiftTypes: ShiftType[] }>("/api/shifts");
      setShifts(shiftData.shiftTypes);
      const settings = await api<{ company: { locations: Location[] }; viewer: { role: string; email?: string } }>("/api/settings");
      setLocations(settings.company?.locations ?? []);
      setCanEdit(["ADMIN","HR"].includes(settings.viewer.role));
      setIsAdmin(settings.viewer?.role === "ADMIN");
      setViewerEmail((settings.viewer?.email ?? "").toLowerCase());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
    setLoading(false);
  }, [q, deptFilter, statusFilter, lifecycleFilter]);

  useEffect(() => {
    const t = setTimeout(load, 250);
    return () => clearTimeout(t);
  }, [load]);

  function openAdd() {
    // Joining date is required by the API; today is the common case.
    setForm({ ...EMPTY, dateOfJoining: todayISO() });
    setMsg(null);
    setAddOpen(true);
  }

  // Everything the Edit dialog can send, as it was when the dialog opened.
  function editPayload(f: typeof EMPTY, x: Extra, status: string) {
    return {
      firstName: f.firstName, lastName: f.lastName, phone: f.phone,
      departmentId: f.departmentId || null, designationId: f.designationId || null,
      locationId: f.locationId || null, defaultShiftId: f.defaultShiftId || null,
      employmentType: f.employmentType, baseSalary: Number(f.baseSalary), status, skillCategory: f.skillCategory || null,
      pfApplicable: f.pfApplicable, epsEligible: f.epsEligible, higherPensionOpted: f.higherPensionOpted, ptExempt: f.ptExempt,
      managerId: x.managerId || null, gender: x.gender || undefined, dateOfBirth: x.dateOfBirth || undefined,
      bankName: x.bankName, bankAccount: x.bankAccount, bankIfsc: x.bankIfsc,
      panNumber: x.panNumber, uanNumber: x.uanNumber, pfNumber: x.pfNumber, esiNumber: x.esiNumber,
      noticePeriodDays: x.noticePeriodDays === "" ? null : Number(x.noticePeriodDays),
      probationEndsOn: x.probationEndsOn || null, confirmedOn: x.confirmedOn || null,
    } as Record<string, unknown>;
  }

  async function openEdit(e: Employee) {
    const base = {
      firstName: e.firstName, lastName: e.lastName, email: e.email, phone: e.phone ?? "",
      employeeCode: e.employeeCode, dateOfJoining: e.dateOfJoining?.slice(0, 10) ?? "",
      departmentId: e.department?.id ?? "", designationId: e.designation?.id ?? "",
      locationId: e.location?.id ?? "", defaultShiftId: e.defaultShift?.id ?? "",
      employmentType: e.employmentType, baseSalary: Number(e.baseSalary), skillCategory: e.skillCategory ?? "", createLogin: false,
      pfApplicable: e.pfApplicable ?? true, epsEligible: e.epsEligible ?? true, higherPensionOpted: e.higherPensionOpted ?? false, ptExempt: e.ptExempt ?? false,
    };
    setForm(base);
    setEditStatus(e.status);
    setMsg(null);
    let x: Extra = EMPTY_EXTRA;
    try {
      // Managers come from every current employee, not the filtered/paged table.
      const [{ employee: d }, all] = await Promise.all([
        api<{ employee: EmployeeDetail & { managerId?: string | null } }>(`/api/employees/${e.id}`),
        api<{ employees: ManagerOption[] }>("/api/employees?view=options&for=employees.edit"),
      ]);
      setManagerOptions(all.employees.filter((m) => m.id !== e.id));
      x = {
        managerId: d.managerId ?? "", gender: d.gender ?? "", dateOfBirth: d.dateOfBirth?.slice(0, 10) ?? "",
        bankName: d.bankName ?? "", bankAccount: d.bankAccount ?? "", bankIfsc: d.bankIfsc ?? "",
        panNumber: d.panNumber ?? "", uanNumber: d.uanNumber ?? "", pfNumber: d.pfNumber ?? "", esiNumber: d.esiNumber ?? "",
        noticePeriodDays: d.noticePeriodDays == null ? "" : String(d.noticePeriodDays),
        probationEndsOn: d.probationEndsOn?.slice(0, 10) ?? "", confirmedOn: d.confirmedOn?.slice(0, 10) ?? "",
      };
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load profile");
      return;
    }
    setExtra(x);
    setOriginal(editPayload(base, x, e.status));
    setEditEmp(e);
  }

  async function openDetail(e: Employee) {
    const request = ++detailRequest.current;
    setDetail(null);
    setDetailLoading(true);
    try {
      const data = await api<{ employee: EmployeeDetail }>(`/api/employees/${e.id}`);
      // Closed (or reopened for someone else) while loading: drop this result.
      if (request === detailRequest.current) setDetail(data.employee);
    } catch (err) {
      if (request === detailRequest.current) setError(err instanceof Error ? err.message : "Failed to load profile");
    }
    if (request === detailRequest.current) setDetailLoading(false);
  }

  async function saveAdd() {
    setMsg(null);
    try {
      const result = await post<{ temporaryPassword?: string; warnings?: string[] }>("/api/employees", { ...form, baseSalary: Number(form.baseSalary), skillCategory: form.skillCategory || undefined });
      // Saved, but HR must check something (for example a joiner under 18).
      result.warnings?.forEach((warning) => toast.info(warning));
      setAddOpen(false);
      if (result.temporaryPassword) {
        setCopied(false);
        setNewLogin({ email: form.email.toLowerCase(), password: result.temporaryPassword });
      }
      await load();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  async function saveEdit() {
    if (!editEmp) return;
    setMsg(null);
    try {
      // Send only what changed, so HR can edit their own contact details
      // without touching (and being refused for) salary or status.
      const next = editPayload(form, extra, editStatus);
      const changes = Object.fromEntries(Object.entries(next).filter(([k, v]) => v !== original[k]));
      if (Object.keys(changes).length) {
        const result = await patch<{ warnings?: string[] }>(`/api/employees/${editEmp.id}`, changes);
        result.warnings?.forEach((warning) => toast.info(warning));
      }
      setEditEmp(null);
      await load();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  async function createLogin(e: Employee) {
    if (!window.confirm(`Create a login for ${e.firstName} ${e.lastName} (${e.email})? A one-time password is shown next.`)) return;
    setError(null);
    try {
      const r = await post<{ email: string; temporaryPassword: string }>(`/api/employees/${e.id}/login`, {});
      setCopied(false);
      setNewLogin({ email: r.email, password: r.temporaryPassword });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create login");
    }
  }

  function openExit(e: Employee) {
    setLastDay(todayISO());
    setExitMsg(null);
    setExiting(e);
  }

  async function exitEmployee() {
    if (!exiting) return;
    setExitMsg(null);
    try {
      await api(`/api/employees/${exiting.id}`, { method: "DELETE", body: JSON.stringify({ lastWorkingDay: lastDay }) });
      setExiting(null);
      await load();
    } catch (err) {
      setExitMsg(err instanceof Error ? err.message : "Failed to exit employee");
    }
  }

  function exportCsv() {
    downloadCsv(`employees-${todayISO()}.csv`, employees.map((e) => ({
      Code: e.employeeCode,
      "First name": e.firstName,
      "Last name": e.lastName,
      Email: e.email,
      Phone: e.phone ?? "",
      Department: e.department?.name ?? "",
      Designation: e.designation?.title ?? "",
      Location: e.location?.name ?? "",
      Shift: e.defaultShift?.name ?? "",
      Type: e.employmentType,
      Status: e.status,
      Lifecycle: e.lifecycle ?? "",
      ...(canEdit ? {"Monthly basic": e.baseSalary} : {}),
      "Date of joining": e.dateOfJoining?.slice(0, 10) ?? "",
    })));
  }

  const fields = (
    <div className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field label="First name"><input className="input" value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} /></Field>
        <Field label="Last name"><input className="input" value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} /></Field>
        <Field label="Email" hint={editEmp ? "Fixed once created (it is the login)" : undefined}><input type="email" className="input" readOnly={!!editEmp} value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></Field>
        <Field label="Phone"><input className="input" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></Field>
        <Field label="Employee code" hint={editEmp ? "Fixed once created" : undefined}><input className="input" readOnly={!!editEmp} value={form.employeeCode} onChange={(e) => setForm({ ...form, employeeCode: e.target.value })} /></Field>
        <Field label="Date of joining" hint={editEmp ? "Fixed once created" : undefined}><input type="date" className="input" readOnly={!!editEmp} value={form.dateOfJoining} onChange={(e) => setForm({ ...form, dateOfJoining: e.target.value })} /></Field>
        <Field label="Department">
          <select className="input" value={form.departmentId} onChange={(e) => setForm({ ...form, departmentId: e.target.value })}>
            <option value="">—</option>
            {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </Field>
        <Field label="Designation">
          <select className="input" value={form.designationId} onChange={(e) => setForm({ ...form, designationId: e.target.value })}>
            <option value="">—</option>
            {designations.map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}
          </select>
        </Field>
        <Field label="Location / plant">
          <select className="input" value={form.locationId} onChange={(e) => setForm({ ...form, locationId: e.target.value })}>
            <option value="">—</option>
            {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        </Field>
        <Field label="Default shift">
          <select className="input" value={form.defaultShiftId} onChange={(e) => setForm({ ...form, defaultShiftId: e.target.value })}>
            <option value="">—</option>
            {shifts.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </Field>
        <Field label="Employment type">
          <select className="input" value={form.employmentType} onChange={(e) => setForm({ ...form, employmentType: e.target.value })}>
            {["PERMANENT", "CONTRACT", "INTERN", "TRAINEE"].map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </Field>
        <Field label="Skill category (minimum wage)" hint="Matched with the plant's industry and zone in the published minimum-wage rule">
          <select className="input" value={form.skillCategory} onChange={(e) => setForm({ ...form, skillCategory: e.target.value })}>
            <option value="">Not set</option>
            {SKILL_CATEGORIES.map((c) => <option key={c} value={c}>{SKILL_LABELS[c]}</option>)}
          </select>
        </Field>
        <Field label="Monthly basic (from this month)"><input type="number" min={0} inputMode="numeric" placeholder="e.g. 25000" className="input" value={form.baseSalary || ""} onChange={(e) => setForm({ ...form, baseSalary: Number(e.target.value) })} /></Field>
      </div>
      {canEdit && (
        <fieldset className="rounded-lg border border-slate-100 bg-slate-50 p-3">
          <legend className="px-1 text-xs font-semibold uppercase tracking-wide text-slate-400">Statutory applicability</legend>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {STATUTORY_FLAGS.map(([key, label, hint]) => (
              <label key={key} className="flex items-start gap-2 text-sm text-slate-600" title={hint}>
                <input type="checkbox" className="mt-0.5" checked={form[key]} onChange={(e) => setForm({ ...form, [key]: e.target.checked })} />
                <span>{label}<span className="block text-[11px] text-slate-400">{hint}</span></span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {editEmp && (
        <div className="rounded-lg border border-slate-100 bg-slate-50 p-3">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Reporting, personal, bank & statutory</p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Reports to (manager)">
              <select className="input" value={extra.managerId} onChange={(e) => setExtra({ ...extra, managerId: e.target.value })}>
                <option value="">—</option>
                {managerOptions.map((m) => <option key={m.id} value={m.id}>{m.firstName} {m.lastName} · {m.employeeCode}</option>)}
              </select>
            </Field>
            <Field label="Gender">
              <select className="input" value={extra.gender} onChange={(e) => setExtra({ ...extra, gender: e.target.value })}>
                <option value="">—</option>
                {["MALE", "FEMALE", "OTHER"].map((g) => <option key={g} value={g}>{g}</option>)}
              </select>
            </Field>
            <Field label="Date of birth"><input type="date" className="input" value={extra.dateOfBirth} onChange={(e) => setExtra({ ...extra, dateOfBirth: e.target.value })} /></Field>
            {([["bankName", "Bank name"], ["bankAccount", "Bank account"], ["bankIfsc", "IFSC"], ["panNumber", "PAN"], ["uanNumber", "UAN"], ["pfNumber", "PF number"], ["esiNumber", "ESI number"]] as const).map(([k, label]) => (
              <Field key={k} label={label}><input className="input" value={extra[k]} onChange={(e) => setExtra({ ...extra, [k]: e.target.value })} /></Field>
            ))}
            <Field label="Notice period (days)" hint="Contractual; used when they resign or are separated. Blank = not recorded">
              <input type="number" min={0} max={365} inputMode="numeric" className="input" value={extra.noticePeriodDays} onChange={(e) => setExtra({ ...extra, noticePeriodDays: e.target.value })} />
            </Field>
            <Field label="Probation ends on"><input type="date" className="input" min={form.dateOfJoining} value={extra.probationEndsOn} onChange={(e) => setExtra({ ...extra, probationEndsOn: e.target.value })} /></Field>
            <Field label="Confirmed on"><input type="date" className="input" min={form.dateOfJoining} value={extra.confirmedOn} onChange={(e) => setExtra({ ...extra, confirmedOn: e.target.value })} /></Field>
          </div>
        </div>
      )}
      {msg && <p className="text-xs text-red-600">{msg}</p>}
    </div>
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Employees</h1>
          <p className="text-sm text-slate-500">{employees.length} people · master data, org & statutory info</p>
        </div>
        <div className="flex gap-2">
          <button className="btn-secondary" onClick={exportCsv} disabled={employees.length === 0}><Download size={15} /> Export CSV</button>
          {canEdit && <button className="btn-primary" onClick={openAdd}><UserPlus size={15} /> Add employee</button>}
        </div>
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}

      <div className="flex flex-wrap gap-2">
        <div className="relative flex-1 min-w-[220px]">
          <Search size={15} className="absolute left-3 top-2.5 text-slate-400" />
          <input placeholder="Search name, code, email..." aria-label="Search employees" className="input pl-9" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <select aria-label="Department" className="input w-48" value={deptFilter} onChange={(e) => setDeptFilter(e.target.value)}>
          <option value="">All departments</option>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name} ({d._count.employees})</option>)}
        </select>
        <select aria-label="Status" className="input w-36" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
          {STATUS_FILTERS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <select aria-label="Lifecycle" className="input w-40" value={lifecycleFilter} onChange={(e) => setLifecycleFilter(e.target.value)}>
          <option value="">Any lifecycle</option>
          {LIFECYCLE_OPTIONS.map((l) => <option key={l} value={l}>{l}</option>)}
        </select>
      </div>

      <Card>
        {loading ? (
          <Spinner />
        ) : employees.length === 0 ? (
          <EmptyState title="No employees found" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px]">
              <thead className="border-b border-slate-100">
                <tr>
                  <th className="th">Employee</th>
                  <th className="th">Department</th>
                  <th className="th">Designation</th>
                  <th className="th">Shift</th>
                  <th className="th">Type</th>
                  <th className="th">Status</th>
                  <th className="th"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {employees.map((e) => (
                  <tr key={e.id} className="hover:bg-slate-50/60">
                    <td className="td">
                      <p className="font-medium">{e.firstName} {e.lastName}</p>
                      <p className="text-[11px] text-slate-500">{e.employeeCode} · {e.email}</p>
                    </td>
                    <td className="td">{e.department?.name ?? "—"}</td>
                    <td className="td">{e.designation?.title ?? "—"}</td>
                    <td className="td">{e.defaultShift?.name ?? "—"}</td>
                    <td className="td"><Badge>{e.employmentType}</Badge></td>
                    <td className="td space-x-1">
                      <Badge tone={statusTone(e.status)}>{e.status}</Badge>
                      {e.lifecycle && e.lifecycle !== "Live" && <Badge tone={lifecycleTone(e.lifecycle)}>{e.lifecycle}</Badge>}
                    </td>
                    <td className="td text-right">
                      <div className="flex justify-end gap-1.5">
                        <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => openDetail(e)} aria-label={`View ${e.firstName}'s profile`}><Eye size={13} /> View</button>
                        {canEdit && <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => openEdit(e)} aria-label={`Edit ${e.firstName}`}><Pencil size={13} /> Edit</button>}
                        {canEdit && !e.user && e.status !== "EXITED" && <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => createLogin(e)} aria-label={`Create login for ${e.firstName}`}><KeyRound size={13} /> Create login</button>}
                        {isAdmin && e.status !== "EXITED" && e.email.toLowerCase() !== viewerEmail && (
                          <button className="btn-danger !px-2.5 !py-1.5" onClick={() => openExit(e)} aria-label={`Exit ${e.firstName}`}><UserMinus size={13} /> Exit</button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal open={addOpen} onClose={() => setAddOpen(false)} title="Add employee" wide>
        {fields}
        <label className="mt-3 flex items-center gap-2 text-sm text-slate-600">
          <input type="checkbox" checked={form.createLogin} onChange={(e) => setForm({ ...form, createLogin: e.target.checked })} />
          Create a login — a one-time temporary password is shown after saving
        </label>
        <div className="mt-3 flex justify-end gap-2">
          <button className="btn-secondary" onClick={() => setAddOpen(false)}>Cancel</button>
          <button className="btn-primary" onClick={saveAdd} disabled={!form.firstName || !form.lastName || !form.email || !form.employeeCode || !form.dateOfJoining}>Save</button>
        </div>
      </Modal>

      <Modal open={!!newLogin} onClose={() => setNewLogin(null)} title="Login created">
        {newLogin && (
          <div className="space-y-3 text-sm">
            <p className="text-slate-600">Share these sign-in details with the employee. The password is shown <b>only once</b> and must be changed at first sign-in.</p>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
              <p className="text-xs text-slate-500">Email</p>
              <p className="font-medium text-slate-800">{newLogin.email}</p>
              <p className="mt-2 text-xs text-slate-500">Temporary password</p>
              <p className="flex items-center gap-2 font-mono text-base font-semibold text-slate-900"><KeyRound size={15} className="text-brand-600" /> {newLogin.password}</p>
            </div>
            <div className="flex justify-end gap-2">
              <button
                className="btn-secondary"
                onClick={async () => {
                  try { await navigator.clipboard.writeText(newLogin.password); setCopied(true); } catch { setCopied(false); }
                }}
              >
                <Copy size={14} /> {copied ? "Copied" : "Copy password"}
              </button>
              <button className="btn-primary" onClick={() => setNewLogin(null)}>Done</button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={!!editEmp} onClose={() => setEditEmp(null)} title={`Edit — ${editEmp?.firstName} ${editEmp?.lastName}`} wide>
        {fields}
        {/* Exit and rehire are administrator decisions; HR sees the status but cannot cross EXITED. */}
        <Field label="Employment status" hint={isAdmin ? "EXITED deactivates the login and records today as the last day (use Exit to pick another day); switching back rehires and restores it" : editEmp?.status === "EXITED" ? "Only an administrator can rehire" : "Only an administrator can exit an employee"}>
          <select className="input" value={editStatus} disabled={!isAdmin && editEmp?.status === "EXITED"} onChange={(e) => setEditStatus(e.target.value)}>
            {STATUSES.filter((s) => isAdmin || s !== "EXITED" || editEmp?.status === "EXITED").map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </Field>
        <div className="mt-3 flex justify-end gap-2">
          <button className="btn-secondary" onClick={() => setEditEmp(null)}>Cancel</button>
          <button className="btn-primary" onClick={saveEdit}>Save changes</button>
        </div>
      </Modal>

      <Modal open={!!exiting} onClose={() => setExiting(null)} title={`Exit — ${exiting?.firstName} ${exiting?.lastName}`}>
        <div className="space-y-3 text-sm">
          <p className="text-slate-600">Their login is deactivated; attendance, leave and payroll history is kept. The full and final settlement uses this last working day.</p>
          {exiting?.lifecycle && ["Notice", "Resigned", "Absconding"].includes(exiting.lifecycle) && (
            <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-900">This employee has an open separation ({exiting.lifecycle}). Relieve or withdraw it on the <a className="underline" href="/separations">Separations</a> page instead.</p>
          )}
          <Field label="Last working day">
            <input type="date" className="input" value={lastDay} min={exiting?.dateOfJoining?.slice(0, 10)} max={todayISO()} onChange={(e) => setLastDay(e.target.value)} />
          </Field>
          {exitMsg && <p className="text-xs text-red-600">{exitMsg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setExiting(null)}>Cancel</button>
            <button className="btn-danger" onClick={exitEmployee} disabled={!lastDay}><UserMinus size={14} /> Mark as exited</button>
          </div>
        </div>
      </Modal>

      <Modal open={detailLoading || !!detail} onClose={() => { detailRequest.current++; setDetail(null); setDetailLoading(false); }} title={`Profile — ${detail ? `${detail.firstName} ${detail.lastName}` : "..."}`} wide>
        {detailLoading || !detail ? (
          <Spinner />
        ) : (
          <div className="space-y-4 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={statusTone(detail.status)}>{detail.status}</Badge>
              {detail.lifecycle && <Badge tone={lifecycleTone(detail.lifecycle)}>{detail.lifecycle}</Badge>}
              <Badge>{detail.employmentType}</Badge>
              {detail.user && <Badge tone="brand">{detail.user.role} login</Badge>}
            </div>

            <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
              <p className="text-slate-500">Code: <b className="text-slate-700">{detail.employeeCode}</b></p>
              <p className="text-slate-500">Email: <b className="text-slate-700">{detail.email}</b></p>
              <p className="text-slate-500">Phone: <b className="text-slate-700">{detail.phone ?? "—"}</b></p>
              <p className="text-slate-500">Joined: <b className="text-slate-700">{fmtDate(detail.dateOfJoining)}</b></p>
              <p className="text-slate-500">Department: <b className="text-slate-700">{detail.department?.name ?? "—"}</b></p>
              <p className="text-slate-500">Designation: <b className="text-slate-700">{detail.designation?.title ?? "—"}</b></p>
              <p className="text-slate-500">Location: <b className="text-slate-700">{detail.location?.name ?? "—"}</b></p>
              <p className="text-slate-500">Shift: <b className="text-slate-700">{detail.defaultShift?.name ?? "—"}</b></p>
              <p className="text-slate-500">Skill category: <b className="text-slate-700">{skillLabel(detail.skillCategory) ?? "—"}</b></p>
              <p className="text-slate-500">Manager: <b className="text-slate-700">{detail.manager ? `${detail.manager.firstName} ${detail.manager.lastName}` : "—"}</b></p>
              {canEdit && <p className="text-slate-500">Monthly basic: <b className="text-slate-700">{fmtMoney(detail.baseSalary)}</b></p>}
              <p className="text-slate-500">Notice period: <b className="text-slate-700">{detail.noticePeriodDays != null ? `${detail.noticePeriodDays} days` : "—"}</b></p>
              <p className="text-slate-500">Probation ends: <b className="text-slate-700">{fmtDate(detail.probationEndsOn)}</b></p>
              <p className="text-slate-500">Confirmed: <b className="text-slate-700">{fmtDate(detail.confirmedOn)}</b></p>
              {canEdit && detail.pfApplicable !== undefined && (
                <p className="text-slate-500 sm:col-span-2">Statutory: <b className="text-slate-700">{[
                  detail.pfApplicable ? "PF" : "No PF", detail.epsEligible ? "EPS" : "No EPS",
                  detail.higherPensionOpted ? "higher pension" : null, detail.ptExempt ? "PT exempt" : "PT applies",
                ].filter(Boolean).join(" · ")}</b></p>
              )}
            </div>

            <div className="rounded-lg border border-slate-100 bg-slate-50 p-3">
              <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Bank & statutory</p>
              {/* Managers never receive these fields: say so instead of showing dashes that read as missing data. */}
              {!canEdit ? (
                <p className="text-xs text-slate-500">Hidden for your role. HR and administrators manage bank and statutory details.</p>
              ) : (
              <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
                <p className="text-slate-500">Bank: <b className="text-slate-700">{detail.bankName ?? "—"}</b></p>
                <p className="text-slate-500">A/C: <b className="text-slate-700">{detail.bankAccount ?? "—"}</b></p>
                <p className="text-slate-500">IFSC: <b className="text-slate-700">{detail.bankIfsc ?? "—"}</b></p>
                <p className="text-slate-500">PAN: <b className="text-slate-700">{detail.panNumber ?? "—"}</b></p>
                <p className="text-slate-500">UAN: <b className="text-slate-700">{detail.uanNumber ?? "—"}</b></p>
                <p className="text-slate-500">PF: <b className="text-slate-700">{detail.pfNumber ?? "—"}</b></p>
                <p className="text-slate-500">ESI: <b className="text-slate-700">{detail.esiNumber ?? "—"}</b></p>
              </div>
              )}
            </div>

            {detail.salary && (
              <p className="text-slate-500">
                Salary structure: <b className="text-slate-700">{detail.salary.structure.name}</b> · basic {fmtMoney(detail.salary.basicAmount)}
              </p>
            )}

            {!!detail.separations?.length && (
              <div>
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Separations</p>
                <ul className="space-y-1.5">
                  {detail.separations.map((s) => (
                    <li key={s.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-100 px-3 py-2">
                      <span className="font-medium text-slate-700">{s.type.replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase())}</span>
                      <Badge>{s.stage}</Badge>
                      <span className="text-xs text-slate-500">
                        Requested {fmtDate(s.requestedOn)}{s.expectedLastDay ? ` · expected ${fmtDate(s.expectedLastDay)}` : ""}{s.actualLastDay ? ` · last day ${fmtDate(s.actualLastDay)}` : ""}
                        {` · notice ${s.noticeDays}d`}{s.noticeWaivedDays ? `, ${s.noticeWaivedDays}d waived` : ""}{s.actualLastDay && s.noticeShortfallDays ? `, ${s.noticeShortfallDays}d short` : ""}
                      </span>
                      <a className="ml-auto text-xs text-brand-700 underline" href={`/separations?id=${encodeURIComponent(s.id)}`}>Open case</a>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {!!detail.statusHistory?.length && (
              <div>
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Status history</p>
                <ol className="space-y-1 border-l border-slate-200 pl-3">
                  {detail.statusHistory.map((h) => (
                    <li key={h.id} className="text-xs text-slate-600">
                      <b className="text-slate-700">{fmtDate(h.effectiveOn)}</b> · {h.fromStatus && h.fromStatus !== h.toStatus ? `${h.fromStatus} → ` : ""}{h.toStatus} · <Badge tone={lifecycleTone(h.lifecycle)}>{h.lifecycle}</Badge>
                      {h.reason && <span className="text-slate-500"> · {h.reason}</span>}
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
