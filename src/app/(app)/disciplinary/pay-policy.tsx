"use client";

import { useCallback, useEffect, useState } from "react";
import { Badge, Card, Modal, Spinner } from "@/components/ui";
import { Entry, Input } from "@/components/operations";
import { api, patch } from "@/lib/client";
import { FINE_LIMIT_MONTHS, FINE_LIMIT_NONE, fineLimitText, policyFromForm, type DisciplinePolicy } from "./pay-policy-form";

interface SettingsView { disciplinePolicy: { policy: DisciplinePolicy; source: string }; viewer: { role: string } }

const SOURCE: Record<string, string> = {
  settings: "company settings",
  default: "the built-in defaults",
  "default (stored policy invalid)": "the built-in defaults (the stored policy is invalid)",
};

/**
 * Disciplinary pay policy (CompanySettings.disciplinePolicyJson): fines
 * recovered from wages and pay during suspension. ADMIN and HR see it; only an
 * admin can change it (PATCH /api/settings is admin-only).
 */
export default function PayPolicyButton() {
  const [view, setView] = useState<SettingsView | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);

  const load = useCallback(async () => {
    try { setView(await api<SettingsView>("/api/settings")); } catch { setView(null); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (!view || !["ADMIN", "HR"].includes(view.viewer.role)) return null;
  const isAdmin = view.viewer.role === "ADMIN";

  async function save(values: Record<string, string>) {
    if (busy) return false;
    setError(null); setMessage(null);
    let policy: DisciplinePolicy;
    try { policy = policyFromForm(values); } catch (e) { setError(e instanceof Error ? e.message : "Invalid policy"); return false; }
    setBusy(true);
    try {
      await patch("/api/settings", { disciplinePolicy: policy });
      await load();
      setVersion((n) => n + 1);
      setMessage("Pay policy saved. It applies to the next payroll calculation.");
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the policy");
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button className="btn-secondary" onClick={() => { setError(null); setMessage(null); setOpen(true); }}>Pay policy</button>
      <Modal open={open} onClose={() => setOpen(false)} title="Disciplinary pay policy" wide>
        <PayPolicyBody view={view} isAdmin={isAdmin} busy={busy} error={error} message={message} version={version} save={save} />
      </Modal>
    </>
  );
}

function PayPolicyBody({ view, isAdmin, busy, error, message, version, save }: {
  view: SettingsView | null; isAdmin: boolean; busy: boolean; error: string | null; message: string | null; version: number;
  save: (values: Record<string, string>) => Promise<boolean>;
}) {
  if (!view) return <Spinner />;
  const { policy: p, source } = view.disciplinePolicy;
  const s = p.suspensionSubsistence;
  return (
    <div className="space-y-4 text-sm">
      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{message}</p>}
      <Card title="Current policy" subtitle={`From ${SOURCE[source] ?? source}.`} action={source === "settings" ? <Badge tone="blue">Company policy</Badge> : <Badge tone="slate">Defaults</Badge>}>
        <ul className="space-y-1.5 text-xs text-slate-600">
          <li>
            <b>Fines:</b> all fines recovered in one wage period are at most <b>{p.fineCapPercent}%</b> of that period&apos;s wages; the rest is carried to later months.
            {p.fineMaxMonths != null
              ? <> A fine is recovered only in the first <b>{fineLimitText(p.fineMaxMonths)}</b> from the month it was imposed; anything left after that is reported, not recovered.</>
              : <> Recovery period: <b>no limit</b>. A fine is recovered over as many months as it takes.</>}
          </li>
          <li>
            <b>Suspension:</b>{" "}
            {p.suspensionCountsAsLop
              ? <>suspended days are paid no normal wages (loss of pay). A subsistence allowance is paid instead: <b>{s.firstPercent}%</b> of the day&apos;s wage for the first <b>{s.firstDays}</b> calendar day(s) of the suspension, <b>{s.laterPercent}%</b> after that.</>
              : <>the company pays full wages during suspension, so suspended days are paid normally and no subsistence allowance is added.</>}
          </li>
        </ul>
      </Card>

      <div className="rounded-lg bg-slate-50 px-3 py-2 text-[11px] leading-relaxed text-slate-500">
        <p>The 3% fine cap is the default because it follows the Payment of Wages Act convention (fines in a wage period at most 3% of the wages). The company may change it.</p>
        <p className="mt-1">The Act also limits recovering a fine to 90 days from the day it was imposed. Payroll counts whole months, so the default recovery period of 3 months approximates that limit. Leaving the months blank keeps that default; choose &quot;No limit&quot; to recover a fine over as many months as it takes.</p>
        <p className="mt-1">The subsistence defaults (50% for the first 90 days, 75% after) are the usual standing-orders convention. Setting both percents to 0 pays no subsistence allowance.</p>
        <p className="mt-1">Changes apply to the next payroll calculation; completed runs keep what they recovered and paid.</p>
      </div>

      {isAdmin ? (
        <fieldset disabled={busy} className="min-w-0">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Change policy</p>
          <Entry key={version} label="Save pay policy" submit={save}>
            <Input name="fineCapPercent" type="number" label="Fine cap (% of the period's wages)" initial={String(p.fineCapPercent)} />
            <Input name="fineLimit" label="Recovery period limit" initial={p.fineMaxMonths === null ? FINE_LIMIT_NONE : FINE_LIMIT_MONTHS} options={[{ value: FINE_LIMIT_MONTHS, label: "Limit to a number of months" }, { value: FINE_LIMIT_NONE, label: "No limit" }]} />
            <Input name="fineMaxMonths" type="number" label="Recovery period (months, blank = default 3; ignored with no limit)" optional initial={p.fineMaxMonths != null ? String(p.fineMaxMonths) : ""} />
            <Input name="suspensionCountsAsLop" label="Suspended days" initial={p.suspensionCountsAsLop ? "yes" : "no"} options={[{ value: "yes", label: "Loss of pay, subsistence paid" }, { value: "no", label: "Full wages, no subsistence" }]} />
            <Input name="firstDays" type="number" label="First period (calendar days)" initial={String(s.firstDays)} />
            <Input name="firstPercent" type="number" label="Subsistence in the first period (%)" initial={String(s.firstPercent)} />
            <Input name="laterPercent" type="number" label="Subsistence after the first period (%)" initial={String(s.laterPercent)} />
          </Entry>
        </fieldset>
      ) : (
        <p className="rounded-lg bg-slate-100 px-3 py-2 text-xs text-slate-600">Company policy is read-only for your role. Only an admin can change it.</p>
      )}
    </div>
  );
}
