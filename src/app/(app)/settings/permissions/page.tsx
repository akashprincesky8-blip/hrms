"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Lock, RotateCcw, Save } from "lucide-react";
import { api } from "@/lib/client";
import { Badge, Card, Spinner, toast } from "@/components/ui";
import { cn } from "@/lib/utils";
import { isEnforced } from "@/lib/permission-enforcement";

type Role = "ADMIN" | "HR" | "MANAGER" | "EMPLOYEE" | "CONTRACTOR";
type Scope = "NONE" | "OWN" | "TEAM" | "PLANT" | "COMPANY";
interface Row {
  key: string; label: string; group: string; description: string | null;
  defaults: Record<Role, Scope>; effective: Record<Role, Scope>; overridden: Record<Role, boolean>;
  allowed: Record<Role, Scope[]>; locked: Role[];
}
interface Matrix { roles: Role[]; scopes: Scope[]; permissions: Row[]; canEdit: boolean }

const ROLE_LABEL: Record<Role, string> = { ADMIN: "Admin", HR: "HR", MANAGER: "Manager", EMPLOYEE: "Employee", CONTRACTOR: "Labour provider" };
const SCOPE_LABEL: Record<Scope, string> = { NONE: "None", OWN: "Own", TEAM: "Team", PLANT: "Plant", COMPANY: "Company" };

/** "ROLE:permission.key" → [role, permission]. */
function splitKey(key: string): [Role, string] {
  const at = key.indexOf(":");
  return [key.slice(0, at) as Role, key.slice(at + 1)];
}

export default function PermissionsPage() {
  const [data, setData] = useState<Matrix | null>(null);
  const [draft, setDraft] = useState<Record<string, Scope>>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [onlyChanged, setOnlyChanged] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await api<Matrix>("/api/permissions"));
      setDraft({});
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load permissions");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const cellKey = (role: Role, permission: string) => `${role}:${permission}`;
  const valueOf = (row: Row, role: Role) => draft[cellKey(role, row.key)] ?? row.effective[role];

  const groups = useMemo(() => {
    const out = new Map<string, Row[]>();
    for (const row of data?.permissions ?? []) {
      if (onlyChanged && !(data?.roles ?? []).some((role) => (draft[cellKey(role, row.key)] ?? row.effective[role]) !== row.defaults[role])) continue;
      out.set(row.group, [...(out.get(row.group) ?? []), row]);
    }
    return [...out.entries()];
  }, [data, draft, onlyChanged]);

  if (!data) return error ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p> : <Spinner label="Loading permissions..." />;

  const pending = Object.entries(draft).filter(([key, scope]) => {
    const [role, permission] = splitKey(key);
    return data.permissions.find((row) => row.key === permission)?.effective[role] !== scope;
  });
  const overriddenCount = data.permissions.reduce((n, row) => n + data.roles.filter((role) => valueOf(row, role) !== row.defaults[role]).length, 0);

  function setCell(row: Row, role: Role, scope: Scope) {
    setDraft((d) => ({ ...d, [cellKey(role, row.key)]: scope }));
  }

  function resetAll() {
    if (!data) return;
    const next: Record<string, Scope> = {};
    for (const row of data.permissions) for (const role of data.roles) if (row.effective[role] !== row.defaults[role]) next[cellKey(role, row.key)] = row.defaults[role];
    setDraft(next);
  }

  async function save() {
    if (!data || !pending.length) return;
    setSaving(true);
    try {
      const changes = pending.map(([key, scope]) => {
        const [role, permission] = splitKey(key);
        const row = data.permissions.find((r) => r.key === permission)!;
        return { role, permission, scope: scope === row.defaults[role] ? null : scope };
      });
      const result = await api<{ changed: number }>("/api/permissions", { method: "PUT", body: JSON.stringify({ changes }) });
      toast.success(`Saved ${result.changed} change${result.changed === 1 ? "" : "s"}`);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save permissions");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Role permissions</h1>
          <p className="text-sm text-slate-500">What each role may do, and how far: own record, team, plant or the whole company</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href="/settings" className="btn-secondary">Back to settings</Link>
          <Link href="/settings/plants" className="btn-secondary">Plants</Link>
          {data.canEdit && (
            <>
              <button className="btn-secondary" onClick={resetAll} disabled={!overriddenCount}><RotateCcw size={15} /> Reset all to default</button>
              <button className="btn-primary" onClick={save} disabled={saving || !pending.length}><Save size={15} /> {saving ? "Saving..." : pending.length ? `Save ${pending.length} change${pending.length === 1 ? "" : "s"}` : "Save"}</button>
            </>
          )}
        </div>
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      <div className="flex flex-wrap items-center gap-3 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
        <span><span className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-amber-300 align-middle" /> differs from the default</span>
        <span><Lock size={11} className="mr-1 inline align-[-1px]" /> fixed (administrators always manage permissions)</span>
        <span>Plant access per user still narrows Company and Plant scopes.</span>
        <span><Badge tone="slate">Not enforced yet</Badge> no code checks it yet; a change has no effect</span>
        <label className="ml-auto flex items-center gap-1.5"><input type="checkbox" checked={onlyChanged} onChange={(e) => setOnlyChanged(e.target.checked)} /> Show only changed rows</label>
        <Badge tone={overriddenCount ? "amber" : "slate"}>{overriddenCount} override{overriddenCount === 1 ? "" : "s"}</Badge>
      </div>

      {data.canEdit && <ComplianceReviewers />}

      {groups.map(([group, rows]) => (
        <Card key={group} title={group}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-slate-500">
                  <th className="py-1.5 pr-3">Permission</th>
                  {data.roles.map((role) => <th key={role} className="min-w-[7.5rem] pr-2">{ROLE_LABEL[role]}</th>)}
                  {data.canEdit && <th />}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const rowChanged = data.roles.some((role) => valueOf(row, role) !== row.defaults[role]);
                  return (
                    <tr key={row.key} className="border-t border-slate-100 align-top">
                      <td className="py-2 pr-3">
                        <span className={cn("font-medium", isEnforced(row.key) ? "text-slate-700" : "text-slate-400")}>{row.label}</span>
                        {!isEnforced(row.key) && <span className="ml-2"><Badge tone="slate">Not enforced yet</Badge></span>}
                        <p className="text-[11px] text-slate-400">{row.key}{row.description ? ` · ${row.description}` : ""}</p>
                        {!isEnforced(row.key) && <p className="text-[11px] text-slate-500">No screen or API checks this permission yet: changing it has no effect for now.</p>}
                      </td>
                      {data.roles.map((role) => {
                        const value = valueOf(row, role);
                        const differs = value !== row.defaults[role];
                        const locked = row.locked.includes(role);
                        const options = row.allowed[role].includes(value) ? row.allowed[role] : [value, ...row.allowed[role]];
                        return (
                          <td key={role} className="py-1.5 pr-2">
                            {locked || !data.canEdit || options.length < 2 ? (
                              <span className={cn("inline-flex items-center gap-1 rounded px-2 py-1 text-xs", differs ? "bg-amber-100 text-amber-800" : "text-slate-600")}>
                                {locked && <Lock size={11} />}{SCOPE_LABEL[value]}
                              </span>
                            ) : (
                              <select
                                aria-label={`${row.label} for ${ROLE_LABEL[role]}`}
                                className={cn("input !py-1 !text-xs", differs && "!border-amber-300 !bg-amber-50")}
                                value={value}
                                onChange={(e) => setCell(row, role, e.target.value as Scope)}
                                title={differs ? `Default: ${SCOPE_LABEL[row.defaults[role]]}` : undefined}
                              >
                                {options.map((scope) => <option key={scope} value={scope}>{SCOPE_LABEL[scope]}{scope === row.defaults[role] ? " (default)" : ""}</option>)}
                              </select>
                            )}
                          </td>
                        );
                      })}
                      {data.canEdit && (
                        <td className="whitespace-nowrap py-1.5 text-right">
                          {rowChanged && (
                            <button
                              className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                              aria-label={`Reset ${row.label} to default`}
                              title="Reset to default"
                              onClick={() => setDraft((d) => ({ ...d, ...Object.fromEntries(data.roles.map((role) => [cellKey(role, row.key), row.defaults[role]])) }))}
                            >
                              <RotateCcw size={14} />
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      ))}
      {!groups.length && <p className="text-sm text-slate-500">No permissions differ from the defaults.</p>}
    </div>
  );
}

interface ReviewerAdmin { id: string; email: string; name: string; employeeCode: string | null; selected: boolean; fromEnv: boolean }

/** The administrators who may approve compensation schedules (PF/ESI/PT terms) that HR proposes. */
function ComplianceReviewers() {
  const [admins, setAdmins] = useState<ReviewerAdmin[] | null>(null);
  const [self, setSelf] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const apply = (r: { admins: ReviewerAdmin[]; self?: string }) => {
    setAdmins(r.admins);
    setSelf(r.self ?? null);
    setChosen(new Set(r.admins.filter((a) => a.selected).map((a) => a.id)));
  };
  useEffect(() => {
    api<{ admins: ReviewerAdmin[]; self?: string }>("/api/settings/compliance-reviewers").then(apply, (e) => setError(e instanceof Error ? e.message : "Failed to load"));
  }, []);
  const changed = !!admins && admins.some((a) => a.selected !== chosen.has(a.id));
  async function save() {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ admins: ReviewerAdmin[]; self?: string }>("/api/settings/compliance-reviewers", { method: "PUT", body: JSON.stringify({ userIds: [...chosen] }) });
      apply(r);
      toast.success("Compliance reviewers saved");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div id="compliance-reviewers">
      <Card title="Compliance reviewers" subtitle="Administrators who may approve the compensation schedules (PF, ESI and PT terms) that HR proposes. Nobody approves their own proposal or their own schedule, so choose at least two.">
        {error && <p role="alert" className="mb-2 text-sm text-red-700">{error}</p>}
        {!admins ? <Spinner /> : (
          <div className="space-y-2">
            {admins.map((a) => {
              // Nobody designates themselves: another administrator adds you.
              const ownUnset = a.id === self && !a.selected && !a.fromEnv;
              return (
              <label key={a.id} className="flex items-center gap-2 text-sm text-slate-700">
                <input type="checkbox" aria-label={`Compliance reviewer ${a.name}`} checked={chosen.has(a.id) || a.fromEnv} disabled={a.fromEnv || ownUnset}
                  onChange={(e) => setChosen((s) => { const next = new Set(s); if (e.target.checked) next.add(a.id); else next.delete(a.id); return next; })} />
                <span className="font-medium">{a.name}</span>
                <span className="text-xs text-slate-400">{a.employeeCode ?? ""} {a.email}</span>
                {a.fromEnv && <Badge tone="slate">set on the server</Badge>}
                {ownUnset && <span className="text-xs text-slate-500">(you: another administrator must add you)</span>}
              </label>
              );
            })}
            {admins.length < 2 && <p className="text-xs text-amber-700">Only one administrator: their own schedule needs a second administrator to approve it (Settings → Users).</p>}
            <button className="btn-primary" onClick={save} disabled={busy || !changed}><Save size={15} /> {busy ? "Saving..." : "Save reviewers"}</button>
          </div>
        )}
      </Card>
    </div>
  );
}
