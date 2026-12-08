"use client";

import { useCallback, useEffect, useState } from "react";
import { Save, Plus, Trash2, Building2, Cake, Megaphone, BadgeCheck, Sparkles } from "lucide-react";
import { api, patch, post, del } from "@/lib/client";
import { Card, Spinner, Field, Modal, EmptyState } from "@/components/ui";
import { fmtDate } from "@/lib/utils";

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
}
interface PayrollRules {
  workingDaysPerMonth: number; hoursPerDay: number; countryPreset: "IN" | "NONE";
  pfWageCeiling: number; pfEmployeeRate: number; esiGrossCeiling: number; esiEmployeeRate: number;
  ptAnnualSlabs: { from: number; to: number; monthly: number }[];
  tdsSlabs: { upto: number; rate: number }[]; standardDeduction: number;
}
interface Dept { id: string; name: string; code: string; _count: { employees: number } }
interface Designation { id: string; title: string; level: number }
interface Holiday { id: string; name: string; date: string; isPaid: boolean; region: string | null }
interface Announcement { id: string; title: string; body: string; publishedAt: string }
interface AppUser { id: string; email: string; role: string; isActive: boolean; mustChangePassword: boolean; employee?: { firstName: string; lastName: string; employeeCode: string } | null }

interface Billing {
  companyGstin?: string; companyStateCode?: string; companyAddress?: string; companyBank?: string;
  invoicePrefix?: string; tallyEndpoint?: string; tallyVersion?: string;
  salesLedger?: string; cgstLedger?: string; sgstLedger?: string; igstLedger?: string;
  roundOffLedger?: string; defaultGstRate?: number; termsText?: string;
}

export default function SettingsPage() {
  const [companyName, setCompanyName] = useState("");
  const [weekOffDay, setWeekOffDay] = useState(0);
  const [timezone, setTimezone] = useState("Asia/Kolkata");
  const [enforceGeoFence, setEnforceGeoFence] = useState(false);
  const [ot, setOt] = useState<OtRules | null>(null);
  const [late, setLate] = useState<LateRules | null>(null);
  const [payroll, setPayroll] = useState<PayrollRules | null>(null);
  const [billing, setBilling] = useState<Billing>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  // Org data
  const [departments, setDepartments] = useState<Dept[]>([]);
  const [designations, setDesignations] = useState<Designation[]>([]);
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [isEditor, setIsEditor] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [users, setUsers] = useState<AppUser[]>([]);

  // New-item modals
  const [orgModal, setOrgModal] = useState<"DEPARTMENT" | "DESIGNATION" | null>(null);
  const [orgForm, setOrgForm] = useState({ name: "", code: "", level: 1 });
  const [holidayOpen, setHolidayOpen] = useState(false);
  const [holidayForm, setHolidayForm] = useState({ name: "", date: "", isPaid: true });
  const [announceOpen, setAnnounceOpen] = useState(false);
  const [announceForm, setAnnounceForm] = useState({ title: "", body: "" });
  const [modalMsg, setModalMsg] = useState<string | null>(null);
  const [aiPoints, setAiPoints] = useState("");
  const [aiTone, setAiTone] = useState("formal");
  const [aiBusy, setAiBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api<{
        company: { name: string; timezone: string; settings?: { weekOffDays: number; enforceGeoFence: boolean } };
        settings: { otRules: OtRules; lateRules: LateRules; payrollRules: PayrollRules; enforceGeoFence: boolean };
        billing: Billing;
        viewer: { role: string };
      }>("/api/settings");
      setCompanyName(data.company.name);
      setWeekOffDay(data.company.settings?.weekOffDays ?? 0);
      setTimezone(data.company.timezone || "Asia/Kolkata");
      setEnforceGeoFence(data.settings.enforceGeoFence);
      setOt(data.settings.otRules);
      setLate(data.settings.lateRules);
      setPayroll(data.settings.payrollRules);
      setBilling(data.billing ?? {});
      setIsEditor(["ADMIN", "HR"].includes(data.viewer.role));
      setIsAdmin(data.viewer.role === "ADMIN");

      const [org, hol, ann] = await Promise.all([
        api<{ departments: Dept[]; designations: Designation[] }>("/api/departments"),
        api<{ holidays: Holiday[] }>("/api/holidays"),
        api<{ announcements: Announcement[] }>("/api/announcements"),
      ]);
      setDepartments(org.departments);
      setDesignations(org.designations);
      setHolidays(hol.holidays);
      setAnnouncements(ann.announcements);
      if (data.viewer.role === "ADMIN") {
        const userData = await api<{ users: AppUser[] }>("/api/users");
        setUsers(userData.users);
      }
      setMsg(null);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Failed to load");
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function save() {
    setSaving(true);
    setMsg(null);
    try {
      await patch("/api/settings", { name: companyName, timezone, enforceGeoFence, weekOffDay, otRules: ot, lateRules: late, payrollRules: payroll, billing });
      setMsg("Settings saved. Rule engines apply to all new punches immediately.");
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Failed to save");
    }
    setSaving(false);
  }

  async function createOrg() {
    if (!orgModal) return;
    setModalMsg(null);
    try {
      await post("/api/departments", orgModal === "DEPARTMENT"
        ? { kind: "DEPARTMENT", name: orgForm.name, code: orgForm.code || orgForm.name.slice(0, 5).toUpperCase() }
        : { kind: "DESIGNATION", name: orgForm.name, level: orgForm.level });
      setOrgModal(null);
      setOrgForm({ name: "", code: "", level: 1 });
      const org = await api<{ departments: Dept[]; designations: Designation[] }>("/api/departments");
      setDepartments(org.departments);
      setDesignations(org.designations);
    } catch (e) {
      setModalMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  async function createHoliday() {
    setModalMsg(null);
    try {
      await post("/api/holidays", holidayForm);
      setHolidayOpen(false);
      setHolidayForm({ name: "", date: "", isPaid: true });
      const hol = await api<{ holidays: Holiday[] }>("/api/holidays");
      setHolidays(hol.holidays);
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
      setMsg(e instanceof Error ? e.message : "Failed to remove");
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
      if (result.temporaryPassword) window.alert(`Temporary password (shown once): ${result.temporaryPassword}\nThe user must change it at next sign-in.`);
    } catch (error) {
      setMsg(error instanceof Error ? error.message : "Could not update user");
    }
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
        <button className="btn-primary" onClick={save} disabled={saving}><Save size={15} /> {saving ? "Saving..." : "Save settings"}</button>
      </div>

      {msg && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{msg}</p>}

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
          {num("Late marks before half-day LOP", late.lateMarksBeforeHalfDay, (v) => setLate({ ...late, lateMarksBeforeHalfDay: v }), 1, "0 disables")}
          <Field label="Deduction type">
            <select className="input" value={late.deductionType} onChange={(e) => setLate({ ...late, deductionType: e.target.value })}>
              {["NONE", "PER_MINUTE", "LATE_MARK", "HALF_DAY"].map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </Field>
          {num("Per-minute amount", late.perMinuteAmount, (v) => setLate({ ...late, perMinuteAmount: v }), 1)}
          {num("Per late-mark amount", late.lateMarkAmount, (v) => setLate({ ...late, lateMarkAmount: v }), 10)}
          {num("Escalate after N marks", late.escalationAfterCount, (v) => setLate({ ...late, escalationAfterCount: v }), 1, "HR notification threshold")}
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={late.allowRegularization} onChange={(e) => setLate({ ...late, allowRegularization: e.target.checked })} /> Allow regularization requests
          </label>
        </div>
      </Card>


      <Card title="Payroll engine" subtitle="Monthly rates and statutory policy used by every new payroll run">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {num("Working days per month", payroll.workingDaysPerMonth, (v) => setPayroll({ ...payroll, workingDaysPerMonth: v }), 1)}
          {num("Hours per day", payroll.hoursPerDay, (v) => setPayroll({ ...payroll, hoursPerDay: v }), 0.5)}
          <Field label="Statutory preset"><select className="input" value={payroll.countryPreset} onChange={(e) => setPayroll({ ...payroll, countryPreset: e.target.value as PayrollRules["countryPreset"] })}><option value="IN">India</option><option value="NONE">None / global</option></select></Field>
          {num("PF wage ceiling", payroll.pfWageCeiling, (v) => setPayroll({ ...payroll, pfWageCeiling: v }), 100)}
          {num("Employee PF rate (%)", payroll.pfEmployeeRate, (v) => setPayroll({ ...payroll, pfEmployeeRate: v }), 0.1)}
          {num("ESI gross ceiling", payroll.esiGrossCeiling, (v) => setPayroll({ ...payroll, esiGrossCeiling: v }), 100)}
          {num("Employee ESI rate (%)", payroll.esiEmployeeRate, (v) => setPayroll({ ...payroll, esiEmployeeRate: v }), 0.05)}
          {num("Standard deduction", payroll.standardDeduction, (v) => setPayroll({ ...payroll, standardDeduction: v }), 1000)}
        </div>
        <p className="mt-3 text-xs text-slate-500">Professional-tax and TDS slabs are retained in the validated payroll policy API; use the India defaults unless your tax administrator supplies updated slabs.</p>
      </Card>

      {/* ---- Billing & Tally ERP ---- */}
      {isEditor && (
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
            <Field label="Sales ledger" hint="must exist in the Tally company">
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
                {[0, 5, 12, 18, 28].map((r) => <option key={r} value={r}>{r}%</option>)}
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
                <select className="input !w-36" value={user.role} onChange={(e) => updateUser(user.id, { role: e.target.value })}>
                  {["ADMIN", "HR", "MANAGER", "EMPLOYEE"].map((role) => <option key={role}>{role}</option>)}
                </select>
                <label className="flex items-center gap-1.5 text-xs text-slate-600"><input type="checkbox" checked={user.isActive} onChange={(e) => updateUser(user.id, { isActive: e.target.checked })} /> Active</label>
                <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => updateUser(user.id, { resetPassword: true })}>Reset password</button>
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* ---- Organization: departments & designations ---- */}
      {isEditor && (
        <Card
          title="Departments & designations"
          subtitle="Used across employees, filters and reporting"
          action={
            <div className="flex gap-2">
              <button className="btn-secondary !px-3 !py-1.5" onClick={() => { setOrgForm({ name: "", code: "", level: 1 }); setOrgModal("DESIGNATION"); }}><BadgeCheck size={14} /> Add designation</button>
              <button className="btn-primary !px-3 !py-1.5" onClick={() => { setOrgForm({ name: "", code: "", level: 1 }); setOrgModal("DEPARTMENT"); }}><Plus size={14} /> Add department</button>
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
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </Card>
      )}

      {/* ---- Holidays ---- */}
      {isEditor && (
        <Card
          title="Holiday calendar"
          subtitle="Holidays feed the OT engine's holiday multiplier and the dashboard"
          action={
            <button className="btn-primary !px-3 !py-1.5" onClick={() => { setHolidayForm({ name: "", date: "", isPaid: true }); setHolidayOpen(true); }}>
              <Cake size={14} /> Add holiday
            </button>
          }
        >
          {holidays.length === 0 ? (
            <EmptyState title="No holidays configured" hint="Add company holidays so OT is paid at the holiday rate" />
          ) : (
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {holidays.map((h) => (
                <div key={h.id} className="flex items-center justify-between rounded-lg border border-slate-100 bg-slate-50 px-3 py-2">
                  <div>
                    <p className="text-sm font-medium text-slate-700">{h.name}</p>
                    <p className="text-[11px] text-slate-400">{fmtDate(h.date)} · {h.isPaid ? "paid" : "unpaid"}{h.region ? ` · ${h.region}` : ""}</p>
                  </div>
                  <button onClick={() => remove("holiday", h.id)} className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" aria-label={`Remove ${h.name}`}>
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}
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
                    <p className="mt-0.5 text-[10px] text-slate-400">{fmtDate(a.publishedAt)}</p>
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

      {/* Dept / designation modal */}
      <Modal open={!!orgModal} onClose={() => setOrgModal(null)} title={orgModal === "DEPARTMENT" ? "Add department" : "Add designation"}>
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
            <button className="btn-primary" onClick={createOrg} disabled={orgForm.name.length < 2}>Create</button>
          </div>
        </div>
      </Modal>

      {/* Holiday modal */}
      <Modal open={holidayOpen} onClose={() => setHolidayOpen(false)} title="Add holiday">
        <div className="space-y-3">
          <Field label="Name"><input className="input" value={holidayForm.name} onChange={(e) => setHolidayForm({ ...holidayForm, name: e.target.value })} placeholder="Independence Day" /></Field>
          <Field label="Date"><input type="date" className="input" value={holidayForm.date} onChange={(e) => setHolidayForm({ ...holidayForm, date: e.target.value })} /></Field>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={holidayForm.isPaid} onChange={(e) => setHolidayForm({ ...holidayForm, isPaid: e.target.checked })} /> Paid holiday
          </label>
          {modalMsg && <p className="text-xs text-red-600">{modalMsg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setHolidayOpen(false)}>Cancel</button>
            <button className="btn-primary" onClick={createHoliday} disabled={!holidayForm.name || !holidayForm.date}>Add</button>
          </div>
        </div>
      </Modal>

      {/* Announcement modal */}
      <Modal open={announceOpen} onClose={() => setAnnounceOpen(false)} title="New announcement">
        <div className="space-y-3">
          {/* AI draft helper — fills the fields below; publishing stays manual */}
          <div className="rounded-xl border border-brand-100 bg-brand-50/60 p-3">
            <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-brand-700">
              <Sparkles size={13} /> Draft with Nupur AI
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
    </div>
  );
}
