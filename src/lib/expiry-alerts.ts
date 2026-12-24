import { z } from "zod";
import type { Prisma, PrismaClient, Role } from "@prisma/client";
import { writeAudit } from "./audit";
import { notifyEmployee, notifyUsers, personName } from "./notify";
import { hiddenFromEmployee } from "./form16-visibility";
import { permissionScope } from "./permissions";
import { addCalendarDays } from "./utils";

/**
 * Expiry alerts: one list of everything that lapses, from four sources.
 *
 *   DOCUMENT           Document.expiryDate (employee documents; rejected ones
 *                      and ones replaced by a newer upload of the same
 *                      category are left out)
 *   CERTIFICATE        current TrainingCertificate.expiresOn
 *   SKILL              EmployeeSkill.expiryAt (skipped when a current training
 *                      certificate of a programme for that skill already
 *                      raises the alert)
 *   CONTRACTOR_LICENCE ContractorLicence.validTo (active contractors)
 *
 * An item is EXPIRED once its date has passed (the expiry day itself is still
 * valid) and DUE from `leadDays` before it. Lead times come from
 * CompanySettings.alertPolicyJson ({ documents, certificates, skills,
 * licences, default }, days), never from code; `default` (30 when absent)
 * fills any kind that is not set.
 *
 * Alerts go out once per item per window: once when it becomes DUE and once
 * more when it EXPIRES. Rows with `alertedAt` (TrainingCertificate,
 * ContractorLicence) are claimed atomically through it; it stores the company
 * date the alert was sent for (UTC midnight), so a renewal that moves the date
 * opens a fresh window without anyone clearing it. Documents and skills have
 * no such column: an EXPIRY_ALERT_SENT audit row with the window key is the
 * dedupe record. A run holds a per-company advisory lock, so two overlapping
 * runs cannot both send.
 */

export const EXPIRY_KINDS = ["DOCUMENT", "CERTIFICATE", "SKILL", "CONTRACTOR_LICENCE"] as const;
export type ExpiryKind = (typeof EXPIRY_KINDS)[number];
export type ExpiryStatus = "EXPIRED" | "DUE";

export const EXPIRY_KIND_LABELS: Record<ExpiryKind, string> = {
  DOCUMENT: "Document",
  CERTIFICATE: "Training certificate",
  SKILL: "Skill certification",
  CONTRACTOR_LICENCE: "Contractor licence",
};

const leadField = z.number().int().min(0).max(3650).optional().catch(undefined);
/** Stored shape of CompanySettings.alertPolicyJson. Unknown or invalid fields fall back to the default. */
export const alertPolicySchema = z.object({
  documents: leadField,
  certificates: leadField,
  skills: leadField,
  licences: leadField,
  default: leadField,
});
export type AlertPolicyInput = z.infer<typeof alertPolicySchema>;
export interface AlertPolicy { documents: number; certificates: number; skills: number; licences: number; default: number }

/** Built-in fallback when a company has not set `default`. */
export const DEFAULT_LEAD_DAYS = 30;

export function readAlertPolicy(json: Prisma.JsonValue | null | undefined): AlertPolicy {
  const parsed = alertPolicySchema.safeParse(json && typeof json === "object" && !Array.isArray(json) ? json : {});
  const p = parsed.success ? parsed.data : {};
  const fallback = p.default ?? DEFAULT_LEAD_DAYS;
  return {
    documents: p.documents ?? fallback,
    certificates: p.certificates ?? fallback,
    skills: p.skills ?? fallback,
    licences: p.licences ?? fallback,
    default: fallback,
  };
}

export function leadDaysFor(policy: AlertPolicy, kind: ExpiryKind): number {
  switch (kind) {
    case "DOCUMENT": return policy.documents;
    case "CERTIFICATE": return policy.certificates;
    case "SKILL": return policy.skills;
    case "CONTRACTOR_LICENCE": return policy.licences;
  }
}

type PolicyClient = Pick<Prisma.TransactionClient, "companySettings">;
export async function companyAlertPolicy(client: PolicyClient, companyId: string): Promise<AlertPolicy> {
  const row = await client.companySettings.findUnique({ where: { companyId }, select: { alertPolicyJson: true } });
  return readAlertPolicy(row?.alertPolicyJson);
}

const DAY = 86_400_000;
/** Calendar date (UTC midnight) of a stored date or timestamp. */
export function dayOf(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}
export const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/** EXPIRED after the expiry day, DUE within `leadDays` of it, otherwise null. */
export function expiryStatus(expiresOn: Date, on: Date, leadDays: number): { status: ExpiryStatus | null; daysLeft: number } {
  const daysLeft = Math.round((dayOf(expiresOn).getTime() - dayOf(on).getTime()) / DAY);
  return { daysLeft, status: daysLeft < 0 ? "EXPIRED" : daysLeft <= leadDays ? "DUE" : null };
}

/** First company date of the item's current window. */
export function windowStart(expiresOn: Date, status: ExpiryStatus, leadDays: number): Date {
  return status === "EXPIRED" ? addCalendarDays(dayOf(expiresOn), 1) : addCalendarDays(dayOf(expiresOn), -leadDays);
}

/** True when `alertedAt` (the company date of the last alert) already covers the current window. */
export function alreadyAlerted(alertedAt: Date | null | undefined, expiresOn: Date, status: ExpiryStatus, leadDays: number): boolean {
  return !!alertedAt && dayOf(alertedAt).getTime() >= windowStart(expiresOn, status, leadDays).getTime();
}

export interface ExpiryItem {
  kind: ExpiryKind;
  /** Source row id (Document, TrainingCertificate, EmployeeSkill, ContractorLicence). */
  id: string;
  /** Dedupe key for one alert window. */
  key: string;
  title: string;
  expiresOn: string;
  daysLeft: number;
  status: ExpiryStatus;
  leadDays: number;
  locationId: string | null;
  employee: { id: string; employeeCode: string; name: string; departmentId: string | null; locationId: string | null; userId: string | null } | null;
  contractor: { id: string; name: string } | null;
  alertedAt: string | null;
  link: string;
}

export interface ExpiryScope {
  /** Employee where-fragment (already plant-narrowed); omitted = every employee of the company. */
  employeeWhere?: Prisma.EmployeeWhereInput;
  /** Plants for contractor licences: null/omitted = all; licences without a plant are always included. */
  plantIds?: string[] | null;
  kinds?: ExpiryKind[];
}

type ReadClient = Pick<PrismaClient, "companySettings" | "document" | "trainingCertificate" | "trainingProgram" | "employeeSkill" | "contractorLicence">;

const employeeSelect = { id: true, employeeCode: true, firstName: true, lastName: true, departmentId: true, locationId: true, userId: true } satisfies Prisma.EmployeeSelect;
type EmployeeRow = Prisma.EmployeeGetPayload<{ select: typeof employeeSelect }>;
const owner = (e: EmployeeRow): ExpiryItem["employee"] => ({ id: e.id, employeeCode: e.employeeCode, name: personName(e), departmentId: e.departmentId, locationId: e.locationId, userId: e.userId });

const LIMIT = 5000;

/**
 * Everything EXPIRED or DUE on `on` (a company calendar date, UTC midnight)
 * for the company, narrowed by `scope`. Sorted by expiry date.
 */
export async function collectExpiries(client: ReadClient, companyId: string, options: { on: Date; scope?: ExpiryScope; policy?: AlertPolicy }): Promise<ExpiryItem[]> {
  const on = dayOf(options.on);
  const policy = options.policy ?? await companyAlertPolicy(client, companyId);
  const scope = options.scope ?? {};
  const kinds = new Set(scope.kinds?.length ? scope.kinds : EXPIRY_KINDS);
  const employeeWhere: Prisma.EmployeeWhereInput = { AND: [{ companyId, status: { not: "EXITED" } }, ...(scope.employeeWhere ? [scope.employeeWhere] : [])] };
  const until = (kind: ExpiryKind) => addCalendarDays(on, leadDaysFor(policy, kind));
  const items: ExpiryItem[] = [];
  const push = (kind: ExpiryKind, id: string, title: string, expires: Date, rest: Pick<ExpiryItem, "employee" | "contractor" | "locationId" | "link"> & { alertedAt?: Date | null }) => {
    const leadDays = leadDaysFor(policy, kind);
    const { status, daysLeft } = expiryStatus(expires, on, leadDays);
    if (!status) return;
    const expiresOn = isoDay(dayOf(expires));
    items.push({
      kind, id, key: `${kind}:${id}:${expiresOn}:${status}`, title, expiresOn, daysLeft, status, leadDays,
      locationId: rest.locationId, employee: rest.employee, contractor: rest.contractor, link: rest.link,
      alertedAt: rest.alertedAt ? rest.alertedAt.toISOString() : null,
    });
  };

  if (kinds.has("DOCUMENT")) {
    const docs = await client.document.findMany({
      where: { employee: employeeWhere, expiryDate: { not: null, lte: until("DOCUMENT") }, status: { not: "REJECTED" } },
      select: { id: true, name: true, category: true, expiryDate: true, uploadedAt: true, employeeId: true, employee: { select: employeeSelect } },
      orderBy: { expiryDate: "asc" },
      take: LIMIT,
    });
    // A newer upload of the same category (a renewed passport, say) replaces the old one.
    const newer = docs.length ? await client.document.findMany({
      where: { employeeId: { in: [...new Set(docs.map((d) => d.employeeId!).filter(Boolean))] }, status: { not: "REJECTED" } },
      select: { employeeId: true, category: true, name: true, uploadedAt: true },
    }) : [];
    for (const doc of docs) {
      if (!doc.employee || !doc.expiryDate) continue;
      const label = doc.category ?? doc.name;
      if (newer.some((n) => n.employeeId === doc.employeeId && (n.category ?? n.name) === label && n.uploadedAt > doc.uploadedAt)) continue;
      push("DOCUMENT", doc.id, label, doc.expiryDate, { employee: owner(doc.employee), contractor: null, locationId: doc.employee.locationId, link: "/documents" });
    }
  }

  let currentCerts: { employeeId: string; programId: string }[] = [];
  if (kinds.has("CERTIFICATE") || kinds.has("SKILL")) {
    const certs = await client.trainingCertificate.findMany({
      where: { companyId, supersededAt: null, expiresOn: { not: null, lte: until("CERTIFICATE") }, employee: employeeWhere },
      select: { id: true, programId: true, employeeId: true, expiresOn: true, certificateNo: true, alertedAt: true, employee: { select: employeeSelect } },
      orderBy: { expiresOn: "asc" },
      take: LIMIT,
    });
    currentCerts = certs;
    if (kinds.has("CERTIFICATE")) {
      const programs = certs.length ? await client.trainingProgram.findMany({ where: { companyId, id: { in: [...new Set(certs.map((c) => c.programId))] } }, select: { id: true, title: true } }) : [];
      for (const cert of certs) {
        const title = programs.find((p) => p.id === cert.programId)?.title ?? "Training";
        push("CERTIFICATE", cert.id, title, cert.expiresOn!, { employee: owner(cert.employee), contractor: null, locationId: cert.employee.locationId, link: "/training?tab=certificates", alertedAt: cert.alertedAt });
      }
    }
  }

  if (kinds.has("SKILL")) {
    const skills = await client.employeeSkill.findMany({
      where: { skill: { companyId }, expiryAt: { not: null, lt: addCalendarDays(until("SKILL"), 1) }, employee: employeeWhere },
      select: { id: true, skillId: true, employeeId: true, expiryAt: true, skill: { select: { name: true } }, employee: { select: employeeSelect } },
      orderBy: { expiryAt: "asc" },
      take: LIMIT,
    });
    // Skills earned through a programme alert through its certificate instead.
    const coveredPrograms = skills.length ? await client.trainingProgram.findMany({
      where: { companyId, skillId: { in: [...new Set(skills.map((s) => s.skillId))] } }, select: { id: true, skillId: true },
    }) : [];
    const current = skills.length ? await client.trainingCertificate.findMany({
      where: { companyId, supersededAt: null, programId: { in: coveredPrograms.map((p) => p.id) }, employeeId: { in: skills.map((s) => s.employeeId) } },
      select: { employeeId: true, programId: true },
    }) : [];
    const covered = new Set([...current, ...currentCerts].map((c) => `${c.employeeId}:${coveredPrograms.find((p) => p.id === c.programId)?.skillId ?? ""}`));
    for (const skill of skills) {
      if (covered.has(`${skill.employeeId}:${skill.skillId}`)) continue;
      push("SKILL", skill.id, skill.skill.name, skill.expiryAt!, { employee: owner(skill.employee), contractor: null, locationId: skill.employee.locationId, link: "/training?tab=skills" });
    }
  }

  if (kinds.has("CONTRACTOR_LICENCE")) {
    const plantIds = scope.plantIds ?? null;
    const licences = await client.contractorLicence.findMany({
      where: {
        companyId, validTo: { not: null, lte: until("CONTRACTOR_LICENCE") }, contractor: { isActive: true },
        ...(plantIds ? { OR: [{ locationId: null }, { locationId: { in: plantIds } }] } : {}),
      },
      select: { id: true, kind: true, number: true, validTo: true, locationId: true, alertedAt: true, contractor: { select: { id: true, name: true } } },
      orderBy: { validTo: "asc" },
      take: LIMIT,
    });
    for (const licence of licences) {
      push("CONTRACTOR_LICENCE", licence.id, `${licence.kind} ${licence.number}`.trim(), licence.validTo!, {
        employee: null, contractor: licence.contractor, locationId: licence.locationId, link: "/contractors", alertedAt: licence.alertedAt,
      });
    }
  }

  return items.sort((a, b) => a.expiresOn.localeCompare(b.expiresOn) || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
}

type SendClient = Pick<PrismaClient, "$transaction">;
type Tx = Prisma.TransactionClient;

interface Recipient { userId: string; plants: string[] | null }

/**
 * Logins that receive the HR digest: active ADMIN/HR/MANAGER users whose
 * `alerts.view` scope is not NONE, each with the plants they may see
 * (null = all). Mirrors the GET route: PLANT scope without plant rows means
 * the user's own plant.
 */
async function alertRecipients(tx: Tx, companyId: string): Promise<Recipient[]> {
  const users = await tx.user.findMany({
    where: { companyId, isActive: true, role: { in: ["ADMIN", "HR", "MANAGER"] } },
    select: { id: true, role: true, employee: { select: { id: true, locationId: true } }, plantAccess: { select: { locationId: true, location: { select: { companyId: true } } } } },
  });
  const out: Recipient[] = [];
  for (const user of users) {
    const scope = await permissionScope({ sub: user.id, role: user.role as Role, companyId }, "alerts.view");
    if (scope === "NONE") continue;
    const rows = user.role === "ADMIN" ? [] : user.plantAccess.filter((r) => r.location.companyId === companyId).map((r) => r.locationId);
    if (rows.length) out.push({ userId: user.id, plants: rows });
    else if (scope === "PLANT") { if (user.employee?.locationId) out.push({ userId: user.id, plants: [user.employee.locationId] }); }
    else out.push({ userId: user.id, plants: null });
  }
  return out;
}

const sees = (r: Recipient, item: ExpiryItem) => !r.plants || (item.kind === "CONTRACTOR_LICENCE" && !item.locationId) || (!!item.locationId && r.plants.includes(item.locationId));

function ownText(item: ExpiryItem) {
  const when = item.status === "EXPIRED" ? `expired on ${item.expiresOn}` : item.daysLeft === 0 ? "expires today" : `expires on ${item.expiresOn} (${item.daysLeft} days)`;
  return { title: `${EXPIRY_KIND_LABELS[item.kind]} ${item.status === "EXPIRED" ? "expired" : "expiring"}: ${item.title}`.slice(0, 190), body: `Your ${item.title} ${when}.` };
}

/** Claim the item's current window; true when this run is the first to alert it. */
async function claim(tx: Tx, companyId: string, item: ExpiryItem, on: Date): Promise<boolean> {
  const expires = new Date(`${item.expiresOn}T00:00:00.000Z`);
  const start = windowStart(expires, item.status, item.leadDays);
  const notCovered = { OR: [{ alertedAt: null }, { alertedAt: { lt: start } }] };
  if (item.kind === "CERTIFICATE") {
    return (await tx.trainingCertificate.updateMany({ where: { id: item.id, companyId, supersededAt: null, ...notCovered }, data: { alertedAt: on } })).count === 1;
  }
  if (item.kind === "CONTRACTOR_LICENCE") {
    return (await tx.contractorLicence.updateMany({ where: { id: item.id, companyId, ...notCovered }, data: { alertedAt: on } })).count === 1;
  }
  const seen = await tx.auditLog.findFirst({
    where: { companyId, action: "EXPIRY_ALERT_SENT", entity: item.kind === "DOCUMENT" ? "Document" : "EmployeeSkill", entityId: item.id, metaJson: { path: ["key"], equals: item.key } },
    select: { id: true },
  });
  return !seen;
}

const ENTITY: Record<ExpiryKind, string> = { DOCUMENT: "Document", CERTIFICATE: "TrainingCertificate", SKILL: "EmployeeSkill", CONTRACTOR_LICENCE: "ContractorLicence" };

export interface AlertRunResult { items: number; alerted: number; notifications: number }

/**
 * Send the alerts due on `on` (company calendar date) for one company:
 * an in-app digest to each HR recipient listing the newly alerted items they
 * may see, and a notification to each employee for their own items.
 * Idempotent: a second run for the same date sends nothing.
 */
export async function sendExpiryAlerts(client: SendClient & ReadClient, companyId: string, onDate: Date): Promise<AlertRunResult> {
  const on = dayOf(onDate);
  return client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`expiry-alerts:${companyId}`}))`;
    const items = await collectExpiries(tx, companyId, { on });
    const fresh: ExpiryItem[] = [];
    for (const item of items) {
      if (!(await claim(tx, companyId, item, on))) continue;
      fresh.push(item);
      await writeAudit({
        companyId, action: "EXPIRY_ALERT_SENT", entity: ENTITY[item.kind], entityId: item.id,
        meta: { key: item.key, kind: item.kind, status: item.status, expiresOn: item.expiresOn, on: isoDay(on), employeeId: item.employee?.id ?? null, contractorId: item.contractor?.id ?? null },
      }, tx);
    }
    let notifications = 0;
    if (fresh.length) {
      for (const recipient of await alertRecipients(tx, companyId)) {
        const mine = fresh.filter((item) => sees(recipient, item));
        if (!mine.length) continue;
        const expired = mine.filter((i) => i.status === "EXPIRED").length;
        const due = mine.length - expired;
        const list = mine.slice(0, 5).map((i) => `${i.title} - ${i.employee?.name ?? i.contractor?.name ?? ""} (${i.expiresOn})`).join("; ");
        notifications += await notifyUsers(tx, [recipient.userId], {
          type: "ALERT",
          title: `Expiry alerts: ${[expired && `${expired} expired`, due && `${due} due`].filter(Boolean).join(", ")}`,
          body: `${list}${mine.length > 5 ? `; and ${mine.length - 5} more` : ""}`.slice(0, 1000),
          link: "/alerts",
        });
      }
      // An unreleased Form 16 Part A must not reach its employee, not even as an expiry notice.
      const hiddenDocs = await hiddenFromEmployee(tx, fresh.filter((i) => i.kind === "DOCUMENT").map((i) => ({ id: i.id, category: i.title })));
      for (const item of fresh) {
        if (!item.employee) continue;
        if (item.kind === "DOCUMENT" && hiddenDocs.has(item.id)) continue;
        notifications += await notifyEmployee(tx, companyId, item.employee.id, { type: "ALERT", ...ownText(item), link: item.link });
      }
    }
    return { items: items.length, alerted: fresh.length, notifications };
  }, { timeout: 120_000, maxWait: 30_000 });
}
