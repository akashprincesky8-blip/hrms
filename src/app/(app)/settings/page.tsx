"use client";

import { useCallback, useEffect, useState } from "react";
import { Save } from "lucide-react";
import { api, patch } from "@/lib/client";
import { Card, Spinner, Field } from "@/components/ui";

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

export default function SettingsPage() {
  const [companyName, setCompanyName] = useState("");
  const [weekOffDay, setWeekOffDay] = useState(0);
  const [ot, setOt] = useState<OtRules | null>(null);
  const [late, setLate] = useState<LateRules | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api<{ company: { name: string; settings?: { weekOffDays: number } }; settings: { otRules: OtRules; lateRules: LateRules } }>("/api/settings");
      setCompanyName(data.company.name);
      setWeekOffDay(data.company.settings?.weekOffDays ?? 0);
      setOt(data.settings.otRules);
      setLate(data.settings.lateRules);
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
      await patch("/api/settings", { name: companyName, weekOffDay, otRules: ot, lateRules: late });
      setMsg("Settings saved. Rule engines apply to all new punches immediately.");
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Failed to save");
    }
    setSaving(false);
  }

  if (loading || !ot || !late) return <Spinner />;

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
          <p className="text-sm text-slate-500">Company profile and the rule engines behind attendance, OT and payroll</p>
        </div>
        <button className="btn-primary" onClick={save} disabled={saving}><Save size={15} /> {saving ? "Saving..." : "Save settings"}</button>
      </div>

      {msg && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{msg}</p>}

      <Card title="Company">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Company name"><input className="input" value={companyName} onChange={(e) => setCompanyName(e.target.value)} /></Field>
          <Field label="Default week-off day">
            <select className="input" value={weekOffDay} onChange={(e) => setWeekOffDay(Number(e.target.value))}>
              {["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((d, i) => (
                <option key={i} value={i}>{d}</option>
              ))}
            </select>
          </Field>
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
    </div>
  );
}
