"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { api, del, patch, post } from "@/lib/client";
import { Card, EmptyState, Field, Modal, Spinner } from "@/components/ui";
import { fmtDate } from "@/lib/utils";
import { categoryLabel, Notice, Table, useSubmit, type Named } from "./shared";

interface Skill { id: string; name: string; category: string; targetLevel: number; holders?: number; programs?: { id: string; title: string }[] }
interface Cell { skillId: string; level: number | null; effective: number; expired: boolean; expiryAt: string | null; gap: number }
interface MatrixData {
  skills: Skill[];
  rows: { employee: { id: string; employeeCode: string; firstName: string; lastName: string }; cells: Cell[] }[];
  gaps: { groupId: string | null; groupName: string; employees: number; skills: { skillId: string; targetLevel: number; belowTarget: number; atTarget: number; averageLevel: number; totalGap: number }[] }[];
  locations: Named[]; departments: Named[]; groupBy: "department" | "plant"; viewer: { canManage: boolean; employeeId: string | null };
}
interface MasterData { skills: Skill[]; categories: string[]; viewer: { canManage: boolean; canEditMaster: boolean } }

const cellTone = (c: Cell, target: number) => (c.expired ? "bg-red-50 text-red-700" : c.effective >= target ? "bg-emerald-50 text-emerald-700" : c.effective > 0 ? "bg-amber-50 text-amber-800" : "text-slate-400");

export function SkillsTab() {
  const [groupBy, setGroupBy] = useState<"department" | "plant">("department");
  const [locationId, setLocationId] = useState("");
  const [departmentId, setDepartmentId] = useState("");
  const [data, setData] = useState<MatrixData | null>(null);
  const [master, setMaster] = useState<MasterData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [editSkill, setEditSkill] = useState<Skill | "new" | null>(null);
  const [editCell, setEditCell] = useState<{ employee: MatrixData["rows"][number]["employee"]; skill: Skill; cell: Cell } | null>(null);

  const load = useCallback(async () => {
    const params = new URLSearchParams({ groupBy });
    if (locationId) params.set("locationId", locationId);
    if (departmentId) params.set("departmentId", departmentId);
    try {
      const [m, s] = await Promise.all([api<MatrixData>(`/api/training/skills/matrix?${params}`), api<MasterData>("/api/training/skills")]);
      setData(m); setMaster(s); setError(null);
    } catch (e) { setError(e instanceof Error ? e.message : "Failed to load"); }
  }, [groupBy, locationId, departmentId]);
  useEffect(() => { void load(); }, [load]);
  const done = async (text: string) => { setEditSkill(null); setEditCell(null); setMessage(text); await load(); };

  return (
    <div className="space-y-3">
      <Notice error={error} message={message} />
      <div className="flex flex-wrap gap-2">
        <select aria-label="Group gaps by" className="input w-44" value={groupBy} onChange={(e) => setGroupBy(e.target.value as typeof groupBy)}>
          <option value="department">Gaps by department</option>
          <option value="plant">Gaps by plant</option>
        </select>
        <select aria-label="Plant" className="input w-44" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
          <option value="">All plants</option>
          {data?.locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
        <select aria-label="Department" className="input w-44" value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
          <option value="">All departments</option>
          {data?.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      </div>

      <Card title="Gap to target" subtitle="Employees below each skill's target level; missing or expired levels count as 0">
        {!data ? <Spinner /> : data.skills.length === 0 ? <EmptyState title="No skills defined" /> : (
          <Table head={[groupBy === "department" ? "Department" : "Plant", "People", ...data.skills.map((s) => `${s.name} (target ${s.targetLevel})`)]} minWidth={300 + data.skills.length * 130}>
            {data.gaps.map((g) => (
              <tr key={g.groupId ?? "none"}>
                <td className="td font-medium">{g.groupName}</td>
                <td className="td">{g.employees}</td>
                {g.skills.map((s) => <td key={s.skillId} className="td text-xs"><span className={s.belowTarget ? "font-semibold text-red-700" : "text-emerald-700"}>{s.belowTarget} below</span><span className="text-slate-500"> · avg {s.averageLevel} · gap {s.totalGap}</span></td>)}
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <Card title="Skill matrix" subtitle={data?.viewer.canManage ? "Select a cell to set a level" : undefined}>
        {!data ? <Spinner /> : data.rows.length === 0 || data.skills.length === 0 ? <EmptyState title="Nothing to show" /> : (
          <Table head={["Employee", ...data.skills.map((s) => s.name)]} minWidth={240 + data.skills.length * 110}>
            {data.rows.map((r) => (
              <tr key={r.employee.id}>
                <td className="td"><p className="font-medium">{r.employee.firstName} {r.employee.lastName}</p><p className="text-[11px] text-slate-500">{r.employee.employeeCode}</p></td>
                {r.cells.map((c) => {
                  const skill = data.skills.find((s) => s.id === c.skillId)!;
                  const label = c.level == null ? "—" : `${c.level}${c.expired ? " (expired)" : ""}`;
                  const editable = data.viewer.canManage && r.employee.id !== data.viewer.employeeId;
                  return (
                    <td key={c.skillId} className="td">
                      {editable ? (
                        <button className={`rounded px-2 py-1 text-xs font-medium ${cellTone(c, skill.targetLevel)}`} onClick={() => setEditCell({ employee: r.employee, skill, cell: c })}
                          aria-label={`${r.employee.firstName} ${skill.name}: ${label}`} title={c.expiryAt ? `Expires ${fmtDate(c.expiryAt)}` : undefined}>{label}</button>
                      ) : <span className={`rounded px-2 py-1 text-xs font-medium ${cellTone(c, skill.targetLevel)}`} title={c.expiryAt ? `Expires ${fmtDate(c.expiryAt)}` : undefined}>{label}</span>}
                    </td>
                  );
                })}
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <Card title="Skills" action={master?.viewer.canEditMaster && <button className="btn-primary" onClick={() => setEditSkill("new")}><Plus size={15} /> New skill</button>}>
        {!master ? <Spinner /> : master.skills.length === 0 ? <EmptyState title="No skills yet" /> : (
          <Table head={["Skill", "Category", "Target level", "People rated", "Trained by", ""]} minWidth={640}>
            {master.skills.map((s) => (
              <tr key={s.id}>
                <td className="td font-medium">{s.name}</td>
                <td className="td text-xs">{categoryLabel(s.category)}</td>
                <td className="td">{s.targetLevel}</td>
                <td className="td">{s.holders ?? 0}</td>
                <td className="td text-xs">{s.programs?.map((p) => p.title).join(", ") || "—"}</td>
                <td className="td text-right">{master.viewer.canEditMaster && <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => setEditSkill(s)} aria-label={`Edit ${s.name}`}>Edit</button>}</td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
      {editSkill && master && <SkillDialog skill={editSkill === "new" ? null : editSkill} categories={master.categories} onClose={() => setEditSkill(null)} onDone={() => done("Skill saved")} />}
      {editCell && <LevelDialog {...editCell} onClose={() => setEditCell(null)} onDone={() => done("Level saved")} />}
    </div>
  );
}

function SkillDialog({ skill, categories, onClose, onDone }: { skill: Skill | null; categories: string[]; onClose: () => void; onDone: () => void }) {
  const [form, setForm] = useState({ name: skill?.name ?? "", category: skill?.category ?? categories[categories.length - 1] ?? "", targetLevel: String(skill?.targetLevel ?? "") });
  const { busy, run, errorView } = useSubmit(onDone);
  const body = { name: form.name, category: form.category, ...(form.targetLevel ? { targetLevel: Number(form.targetLevel) } : {}) };
  return (
    <Modal open onClose={onClose} title={skill ? `Edit ${skill.name}` : "New skill"}>
      <div className="space-y-3 text-sm">
        <Field label="Name"><input className="input" value={form.name} maxLength={120} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
        <Field label="Category"><select className="input" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>{categories.map((c) => <option key={c} value={c}>{categoryLabel(c)}</option>)}</select></Field>
        <Field label="Target level (1-5)" hint="Blank: the default target"><input type="number" min={1} max={5} className="input" value={form.targetLevel} onChange={(e) => setForm({ ...form, targetLevel: e.target.value })} /></Field>
        {errorView}
        <div className="flex justify-end gap-2">
          {skill && <button className="btn-danger mr-auto" disabled={busy} onClick={() => { if (window.confirm(`Delete ${skill.name} and every level recorded for it?`)) void run(() => del(`/api/training/skills/${skill.id}`)); }}>Delete</button>}
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || form.name.trim().length < 2} onClick={() => run(() => (skill ? patch(`/api/training/skills/${skill.id}`, body) : post("/api/training/skills", body)))}>Save</button>
        </div>
      </div>
    </Modal>
  );
}

function LevelDialog({ employee, skill, cell, onClose, onDone }: { employee: { id: string; firstName: string; lastName: string }; skill: Skill; cell: Cell; onClose: () => void; onDone: () => void }) {
  const [level, setLevel] = useState(String(cell.level ?? skill.targetLevel));
  const [expiryAt, setExpiryAt] = useState(cell.expiryAt ?? "");
  const { busy, run, errorView } = useSubmit(onDone);
  return (
    <Modal open onClose={onClose} title={`${employee.firstName} ${employee.lastName} — ${skill.name}`}>
      <div className="space-y-3 text-sm">
        <Field label="Level (1-5)" hint={`Target ${skill.targetLevel}`}><input type="number" min={1} max={5} className="input" value={level} onChange={(e) => setLevel(e.target.value)} /></Field>
        <Field label="Expires (optional)" hint="For licences and certifications that lapse"><input type="date" className="input" value={expiryAt} onChange={(e) => setExpiryAt(e.target.value)} /></Field>
        {errorView}
        <div className="flex justify-end gap-2">
          {cell.level != null && <button className="btn-danger mr-auto" disabled={busy} onClick={() => run(() => api("/api/training/skills/levels", { method: "DELETE", body: JSON.stringify({ employeeId: employee.id, skillId: skill.id }) }))}>Remove</button>}
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !level} onClick={() => run(() => api("/api/training/skills/levels", { method: "PUT", body: JSON.stringify({ employeeId: employee.id, skillId: skill.id, level: Number(level), expiryAt: expiryAt || null }) }))}>Save</button>
        </div>
      </div>
    </Modal>
  );
}
