import { z } from "zod";
import type { ContractorChallan, ContractorLicence, Prisma, Role } from "@prisma/client";
import { db } from "./db";
import { dateOnlySchema, monthSchema } from "./validation";
import { ApiError } from "./errors";
import { writeAudit } from "./audit";
import { permissionScope, requirePermission } from "./permissions";
import { approverUserIds, notifyUsers } from "./notify";
import { plantIdsFor } from "./plant-scope";
import { monthStart, parseDateOnly } from "./utils";

/**
 * Contract-labour compliance of labour providers (Contractor).
 *
 * Licences: CLRA licence, PF / ESI codes, WC policy, GST... with validity and,
 * for the CLRA licence, the most workers it allows (`maxWorkers`), company-wide
 * or for one plant (`locationId`). HR verifies them (contractors.compliance);
 * editing a licence clears its verification, and changing its validity clears
 * `alertedAt` so the expiry-alert job warns again about the renewed licence.
 *
 * Headcount: workers deployed this month (ContractorWorker rows dated the
 * month's first day, active, not left before today), per plant through the
 * worker's employee record. Each CLRA licence valid today is compared with the
 * workers it covers (its plant, or all of them when it names no plant); more
 * workers than `maxWorkers` is a breach. A plant with `CLRA_MIN_WORKERS` or more
 * of a provider's workers and no valid CLRA licence covering it is flagged too.
 *
 * Challans: the provider submits its monthly PF and ESI challans through the
 * portal (one per kind and month; a rejected one may be submitted again until
 * verified). HR verifies or rejects with remarks; nobody verifies a challan
 * they recorded themselves. A month in which the provider had workers deployed
 * needs both challans once the due date (the 15th of the next month) has
 * passed: a missing or rejected one is a gap on the dashboard.
 */

type Tx = Prisma.TransactionClient;
type Client = Tx | typeof db;
type Actor = { sub: string; companyId: string; role?: string };

export const LICENCE_KINDS = ["CLRA_LICENCE", "PF_CODE", "ESI_CODE", "WC_POLICY", "GST", "OTHER"] as const;
export type LicenceKind = (typeof LICENCE_KINDS)[number];
export const LICENCE_KIND_LABELS: Record<LicenceKind, string> = {
  CLRA_LICENCE: "CLRA licence", PF_CODE: "PF establishment code", ESI_CODE: "ESI employer code",
  WC_POLICY: "Workmen's compensation policy", GST: "GST registration", OTHER: "Other",
};
export const CHALLAN_KINDS = ["PF", "ESI"] as const;
export type ChallanKind = (typeof CHALLAN_KINDS)[number];
export const CHALLAN_STATUSES = ["SUBMITTED", "VERIFIED", "REJECTED"] as const;
export type ChallanStatus = (typeof CHALLAN_STATUSES)[number];

/** A licence ending within this many days is "expiring". */
export const EXPIRING_DAYS = 30;
/** PF and ESI for a month are due by this day of the next month. */
export const CHALLAN_DUE_DAY = 15;
/** How many past months the dashboard checks for missing challans. */
export const LOOKBACK_MONTHS = 6;
/** CLRA applies to a contractor with this many workers at an establishment. */
export const CLRA_MIN_WORKERS = 20;

export const COMPLIANCE_LINK = "/contractors/compliance";
export const PORTAL_LINK = "/supplier/compliance";

// ---------- Access ----------

type PermissionSession = { sub: string; companyId: string; role: Role; contractorId?: string };

/**
 * HR side. "view" (dashboard, licence upkeep): contractors.manage or
 * contractors.compliance. "verify" (verify licences, review challans):
 * contractors.compliance only.
 */
export async function requireComplianceStaff(session: PermissionSession, need: "view" | "verify"): Promise<void> {
  if (session.role === "CONTRACTOR") throw new ApiError(403, "You do not have permission for this action");
  if (need === "view" && (await permissionScope(session, "contractors.manage")) !== "NONE") return;
  await requirePermission(session, "contractors.compliance");
}

/**
 * Plant limits on licences: a user limited to some plants sees and changes
 * company-wide licences (no plant) and licences of its own plants only.
 * Returns the extra where-fragment ({} when unrestricted).
 */
export async function licencePlantWhere(session: PermissionSession): Promise<Prisma.ContractorLicenceWhereInput> {
  const plants = await plantIdsFor(session);
  return plants ? { OR: [{ locationId: null }, { locationId: { in: plants } }] } : {};
}

/** Refuse (404, like an unknown licence) a licence plant outside the session's plants. */
export async function assertLicencePlant(session: PermissionSession, locationId: string | null | undefined, what = "Licence"): Promise<void> {
  if (!locationId) return;
  const plants = await plantIdsFor(session);
  if (plants && !plants.includes(locationId)) throw new ApiError(404, `${what} not found`);
}

/** Provider side: the portal login's own provider id (contractors.portal OWN), never one from the request. */
export async function requirePortalContractor(session: PermissionSession): Promise<string> {
  if (session.role !== "CONTRACTOR") throw new ApiError(403, "You do not have permission for this action");
  await requirePermission(session, "contractors.portal", "OWN");
  if (!session.contractorId) throw new ApiError(403, "This login is not linked to a labour provider");
  return session.contractorId;
}

// ---------- Pure helpers ----------

const DAY = 86400_000;
const isoDay = (date: Date) => date.toISOString().slice(0, 10);
const monthOf = (date: Date) => date.toISOString().slice(0, 7);

export function addMonths(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
}

export type LicenceStatus = "VALID" | "EXPIRING" | "EXPIRED" | "NO_EXPIRY";

/** Whole days from today to validTo (negative once expired), or null without an end date. */
export function daysUntil(validTo: Date | null | undefined, today: Date): number | null {
  if (!validTo) return null;
  return Math.round((Date.UTC(validTo.getUTCFullYear(), validTo.getUTCMonth(), validTo.getUTCDate()) - today.getTime()) / DAY);
}

/** A licence is valid through its validTo day. */
export function licenceStatus(validTo: Date | null | undefined, today: Date, days = EXPIRING_DAYS): LicenceStatus {
  const left = daysUntil(validTo, today);
  if (left == null) return "NO_EXPIRY";
  if (left < 0) return "EXPIRED";
  return left <= days ? "EXPIRING" : "VALID";
}

/** Valid on `today`: started (or no start) and not ended. */
export function licenceInForce(licence: Pick<ContractorLicence, "issuedOn" | "validTo">, today: Date): boolean {
  if (licence.issuedOn && licence.issuedOn.getTime() > today.getTime()) return false;
  return !licence.validTo || licence.validTo.getTime() >= today.getTime();
}

/** The day a month's PF/ESI challans are due (the 15th of the next month). */
export function challanDueDate(month: string): Date {
  return new Date(`${addMonths(month, 1)}-${String(CHALLAN_DUE_DAY).padStart(2, "0")}T00:00:00.000Z`);
}

/** Past months, newest first, whose challans were due before today. */
export function overdueMonths(today: Date, lookback = LOOKBACK_MONTHS): string[] {
  const current = monthOf(today);
  const months: string[] = [];
  for (let i = 1; i <= lookback; i++) {
    const month = addMonths(current, -i);
    if (challanDueDate(month).getTime() < today.getTime()) months.push(month);
  }
  return months;
}

type LicenceLike = Pick<ContractorLicence, "id" | "kind" | "number" | "locationId" | "issuedOn" | "validTo" | "maxWorkers">;
export interface HeadcountBreach { licenceId: string; number: string; locationId: string | null; maxWorkers: number; count: number }
export interface HeadcountFindings {
  total: number;
  byPlant: { locationId: string | null; count: number }[];
  breaches: HeadcountBreach[];
  /** Plants with at least `threshold` workers and no valid CLRA licence covering them. */
  unlicensed: { locationId: string | null; count: number }[];
}

/** Compare deployed workers with the CLRA licences valid today. */
export function headcountFindings(workers: { locationId: string | null }[], licences: LicenceLike[], today: Date, threshold = CLRA_MIN_WORKERS): HeadcountFindings {
  const counts = new Map<string | null, number>();
  for (const worker of workers) counts.set(worker.locationId, (counts.get(worker.locationId) ?? 0) + 1);
  const total = workers.length;
  const clra = licences.filter((licence) => licence.kind === "CLRA_LICENCE" && licenceInForce(licence, today));
  const breaches: HeadcountBreach[] = [];
  for (const licence of clra) {
    if (licence.maxWorkers == null) continue;
    const count = licence.locationId ? counts.get(licence.locationId) ?? 0 : total;
    if (count > licence.maxWorkers) breaches.push({ licenceId: licence.id, number: licence.number, locationId: licence.locationId, maxWorkers: licence.maxWorkers, count });
  }
  const companyWide = clra.some((licence) => !licence.locationId);
  const unlicensed = [...counts.entries()]
    .filter(([locationId, count]) => count >= threshold && !companyWide && !clra.some((licence) => locationId && licence.locationId === locationId))
    .map(([locationId, count]) => ({ locationId, count }));
  return { total, byPlant: [...counts.entries()].map(([locationId, count]) => ({ locationId, count })), breaches, unlicensed };
}

export interface ChallanGap { month: string; kind: ChallanKind; state: "MISSING" | "REJECTED" }

/** PF/ESI challans missing (or only rejected) for overdue months in which workers were deployed. */
export function challanGaps(deployedMonths: Iterable<string>, challans: Pick<ContractorChallan, "kind" | "month" | "status">[], months: string[]): ChallanGap[] {
  const deployed = new Set(deployedMonths);
  const byKey = new Map(challans.map((challan) => [`${challan.kind}:${challan.month}`, challan.status]));
  const gaps: ChallanGap[] = [];
  for (const month of months) {
    if (!deployed.has(month)) continue;
    for (const kind of CHALLAN_KINDS) {
      const status = byKey.get(`${kind}:${month}`);
      if (!status) gaps.push({ month, kind, state: "MISSING" });
      else if (status === "REJECTED") gaps.push({ month, kind, state: "REJECTED" });
    }
  }
  return gaps;
}

// ---------- Queries ----------

/** Workers deployed for a month (active roster rows), with the plant of each. */
async function deployedWorkers(client: Client, companyId: string, month: string, today: Date, contractorIds?: string[]) {
  const rows = await client.contractorWorker.findMany({
    where: {
      contractor: { companyId, ...(contractorIds ? { id: { in: contractorIds } } : {}) },
      date: monthStart(month), isActive: true,
      OR: [{ employeeId: null }, { employee: { companyId, OR: [{ dateOfLeaving: null }, { dateOfLeaving: { gte: today } }] } }],
    },
    select: { contractorId: true, employee: { select: { locationId: true } } },
  });
  const byContractor = new Map<string, { locationId: string | null }[]>();
  for (const row of rows) {
    const list = byContractor.get(row.contractorId) ?? [];
    list.push({ locationId: row.employee?.locationId ?? null });
    byContractor.set(row.contractorId, list);
  }
  return byContractor;
}

/** Months (YYYY-MM) in which each provider had active roster rows, within [from, to]. */
async function deploymentMonths(client: Client, companyId: string, from: string, to: string, contractorIds?: string[]) {
  const rows = await client.contractorWorker.findMany({
    where: { contractor: { companyId, ...(contractorIds ? { id: { in: contractorIds } } : {}) }, isActive: true, date: { gte: monthStart(from), lte: monthStart(to) } },
    select: { contractorId: true, date: true },
    distinct: ["contractorId", "date"],
  });
  const byContractor = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!row.date) continue;
    const set = byContractor.get(row.contractorId) ?? new Set<string>();
    set.add(monthOf(row.date));
    byContractor.set(row.contractorId, set);
  }
  return byContractor;
}

/** Roster size per provider for one month (for comparing with a challan's worker count). */
export async function rosterSize(client: Client, companyId: string, month: string, contractorIds: string[]) {
  if (!contractorIds.length) return new Map<string, number>();
  const rows = await client.contractorWorker.groupBy({
    by: ["contractorId"], where: { contractor: { companyId }, contractorId: { in: contractorIds }, date: monthStart(month), isActive: true }, _count: { _all: true },
  });
  return new Map(rows.map((row) => [row.contractorId, row._count._all]));
}

export type ComplianceWarning =
  | { type: "LICENCE_EXPIRED" | "LICENCE_EXPIRING"; licenceId: string; message: string }
  | { type: "HEADCOUNT_BREACH"; licenceId: string; locationId: string | null; message: string }
  | { type: "NO_CLRA_LICENCE"; locationId: string | null; message: string }
  | { type: "CHALLAN_MISSING" | "CHALLAN_REJECTED"; month: string; kind: ChallanKind; message: string };

export interface ComplianceOptions { days?: number; threshold?: number; lookback?: number; contractorIds?: string[] }

/**
 * Per-provider compliance picture on `today` (company date): licence status,
 * this month's headcount against CLRA licences, challan gaps, warnings.
 */
export async function complianceOverview(client: Client, companyId: string, today: Date, options: ComplianceOptions = {}) {
  const days = options.days ?? EXPIRING_DAYS;
  const threshold = options.threshold ?? CLRA_MIN_WORKERS;
  const months = overdueMonths(today, options.lookback ?? LOOKBACK_MONTHS);
  const month = monthOf(today);
  const ids = options.contractorIds;
  const [contractors, licences, plants, workers, deployments, challans] = await Promise.all([
    client.contractor.findMany({ where: { companyId, ...(ids ? { id: { in: ids } } : {}) }, select: { id: true, name: true, isActive: true }, orderBy: { name: "asc" } }),
    client.contractorLicence.findMany({ where: { companyId, ...(ids ? { contractorId: { in: ids } } : {}) }, orderBy: [{ kind: "asc" }, { validTo: "asc" }] }),
    client.location.findMany({ where: { companyId }, select: { id: true, name: true } }),
    deployedWorkers(client, companyId, month, today, ids),
    months.length ? deploymentMonths(client, companyId, months[months.length - 1], months[0], ids) : Promise.resolve(new Map<string, Set<string>>()),
    client.contractorChallan.findMany({ where: { companyId, ...(ids ? { contractorId: { in: ids } } : {}), OR: [{ month: { in: months } }, { status: "SUBMITTED" }] }, select: { contractorId: true, kind: true, month: true, status: true } }),
  ]);
  const plantName = new Map(plants.map((plant) => [plant.id, plant.name]));
  const plantLabel = (id: string | null) => (id ? plantName.get(id) ?? "Plant" : "No plant set");

  const rows = contractors.map((contractor) => {
    const own = licences.filter((licence) => licence.contractorId === contractor.id);
    const deployed = workers.get(contractor.id) ?? [];
    const head = headcountFindings(deployed, own, today, threshold);
    const ownChallans = challans.filter((challan) => challan.contractorId === contractor.id);
    const gaps = challanGaps(deployments.get(contractor.id) ?? [], ownChallans, months);
    const warnings: ComplianceWarning[] = [];
    const licenceRows = own.map((licence) => {
      const status = licenceStatus(licence.validTo, today, days);
      if (contractor.isActive && (status === "EXPIRED" || status === "EXPIRING")) {
        const left = daysUntil(licence.validTo, today)!;
        warnings.push({
          type: status === "EXPIRED" ? "LICENCE_EXPIRED" : "LICENCE_EXPIRING", licenceId: licence.id,
          message: status === "EXPIRED"
            ? `${LICENCE_KIND_LABELS[licence.kind as LicenceKind] ?? licence.kind} ${licence.number} expired on ${isoDay(licence.validTo!)}`
            : `${LICENCE_KIND_LABELS[licence.kind as LicenceKind] ?? licence.kind} ${licence.number} expires in ${left} day${left === 1 ? "" : "s"} (${isoDay(licence.validTo!)})`,
        });
      }
      return {
        id: licence.id, kind: licence.kind, kindLabel: LICENCE_KIND_LABELS[licence.kind as LicenceKind] ?? licence.kind, number: licence.number,
        locationId: licence.locationId, plant: licence.locationId ? plantLabel(licence.locationId) : null,
        issuedOn: licence.issuedOn ? isoDay(licence.issuedOn) : null, validTo: licence.validTo ? isoDay(licence.validTo) : null,
        maxWorkers: licence.maxWorkers, verified: !!licence.verifiedAt, verifiedAt: licence.verifiedAt, verifiedById: licence.verifiedById,
        status, daysLeft: daysUntil(licence.validTo, today), inForce: licenceInForce(licence, today), documentId: licence.documentId,
      };
    });
    for (const breach of head.breaches) {
      warnings.push({
        type: "HEADCOUNT_BREACH", licenceId: breach.licenceId, locationId: breach.locationId,
        message: `${breach.count} workers deployed${breach.locationId ? ` at ${plantLabel(breach.locationId)}` : ""}; CLRA licence ${breach.number} allows ${breach.maxWorkers}`,
      });
    }
    for (const gap of head.unlicensed) {
      warnings.push({ type: "NO_CLRA_LICENCE", locationId: gap.locationId, message: `${gap.count} workers at ${plantLabel(gap.locationId)} and no CLRA licence in force` });
    }
    for (const gap of gaps) {
      warnings.push({
        type: gap.state === "MISSING" ? "CHALLAN_MISSING" : "CHALLAN_REJECTED", month: gap.month, kind: gap.kind,
        message: gap.state === "MISSING" ? `${gap.kind} challan for ${gap.month} not submitted (due ${isoDay(challanDueDate(gap.month))})` : `${gap.kind} challan for ${gap.month} was rejected; awaiting resubmission`,
      });
    }
    const severe = warnings.some((w) => w.type === "HEADCOUNT_BREACH" || w.type === "LICENCE_EXPIRED" || w.type === "NO_CLRA_LICENCE" || w.type === "CHALLAN_MISSING");
    return {
      contractor,
      licences: licenceRows,
      headcount: { month, total: head.total, byPlant: head.byPlant.map((p) => ({ ...p, plant: plantLabel(p.locationId) })) },
      breaches: head.breaches.map((b) => ({ ...b, plant: b.locationId ? plantLabel(b.locationId) : null })),
      unlicensed: head.unlicensed.map((u) => ({ ...u, plant: plantLabel(u.locationId) })),
      challanGaps: gaps,
      pendingChallans: ownChallans.filter((challan) => challan.status === "SUBMITTED").length,
      warnings,
      status: severe ? "ACTION" : warnings.length ? "WATCH" : "OK",
    };
  });
  return { today: isoDay(today), month, checkedMonths: months, expiringDays: days, clraThreshold: threshold, rows };
}

// ---------- Licences ----------

const dayInput = dateOnlySchema.transform((value) => parseDateOnly(value)!);

/** Request fields of a licence (create: all of kind + number; edit: any). */
export const licenceFields = {
  kind: z.enum(LICENCE_KINDS),
  number: z.string().trim().min(2).max(80),
  locationId: z.string().min(1).max(64).nullable().optional(),
  issuedOn: dayInput.nullable().optional(),
  validTo: dayInput.nullable().optional(),
  maxWorkers: z.number().int().min(1).max(100_000).nullable().optional(),
};

export const challanSchema = z.object({
  kind: z.enum(CHALLAN_KINDS),
  month: monthSchema,
  amount: z.number().positive().max(1_000_000_000),
  workerCount: z.number().int().min(0).max(100_000),
  challanRef: z.string().trim().min(3).max(60),
  paidOn: dayInput,
});

export interface LicenceInput {
  kind: LicenceKind;
  number: string;
  locationId?: string | null;
  issuedOn?: Date | null;
  validTo?: Date | null;
  maxWorkers?: number | null;
}

async function checkLicence(tx: Tx, companyId: string, input: LicenceInput) {
  if (input.kind === "CLRA_LICENCE" && (!input.validTo || input.maxWorkers == null)) throw new ApiError(400, "A CLRA licence needs its valid-to date and the most workers it allows");
  if (input.maxWorkers != null && input.kind !== "CLRA_LICENCE") throw new ApiError(400, "Only a CLRA licence carries a worker limit");
  if (input.issuedOn && input.validTo && input.validTo.getTime() < input.issuedOn.getTime()) throw new ApiError(400, "Valid-to cannot be before the issue date");
  if (input.locationId) {
    const plant = await tx.location.findFirst({ where: { id: input.locationId, companyId }, select: { id: true } });
    if (!plant) throw new ApiError(404, "Plant not found");
  }
}

export async function createLicence(tx: Tx, actor: Actor, contractorId: string, input: LicenceInput) {
  const contractor = await tx.contractor.findFirst({ where: { id: contractorId, companyId: actor.companyId }, select: { id: true } });
  if (!contractor) throw new ApiError(404, "Contractor not found");
  await checkLicence(tx, actor.companyId, input);
  const licence = await tx.contractorLicence.create({
    data: {
      companyId: actor.companyId, contractorId: contractor.id, kind: input.kind, number: input.number,
      locationId: input.locationId ?? null, issuedOn: input.issuedOn ?? null, validTo: input.validTo ?? null, maxWorkers: input.maxWorkers ?? null,
    },
  });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "CONTRACTOR_LICENCE_ADDED", entity: "ContractorLicence", entityId: licence.id, meta: { contractorId: contractor.id, kind: input.kind, number: input.number, validTo: input.validTo ? isoDay(input.validTo) : null, maxWorkers: input.maxWorkers ?? null } }, tx);
  return licence;
}

async function lockLicence(tx: Tx, companyId: string, id: string): Promise<ContractorLicence> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "ContractorLicence" WHERE id = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Licence not found");
  return tx.contractorLicence.findUniqueOrThrow({ where: { id } });
}

/** Edit a licence. Any change clears verification; a new validity also clears the expiry alert stamp. */
export async function updateLicence(tx: Tx, actor: Actor, id: string, patch: Partial<LicenceInput>) {
  const current = await lockLicence(tx, actor.companyId, id);
  const next: LicenceInput = {
    kind: (patch.kind ?? current.kind) as LicenceKind,
    number: patch.number ?? current.number,
    locationId: patch.locationId !== undefined ? patch.locationId : current.locationId,
    issuedOn: patch.issuedOn !== undefined ? patch.issuedOn : current.issuedOn,
    validTo: patch.validTo !== undefined ? patch.validTo : current.validTo,
    maxWorkers: patch.maxWorkers !== undefined ? patch.maxWorkers : current.maxWorkers,
  };
  await checkLicence(tx, actor.companyId, next);
  const validityChanged = (next.validTo?.getTime() ?? null) !== (current.validTo?.getTime() ?? null);
  const licence = await tx.contractorLicence.update({
    where: { id: current.id },
    data: {
      kind: next.kind, number: next.number, locationId: next.locationId ?? null, issuedOn: next.issuedOn ?? null, validTo: next.validTo ?? null,
      maxWorkers: next.maxWorkers ?? null, verifiedById: null, verifiedAt: null, ...(validityChanged ? { alertedAt: null } : {}),
    },
  });
  await writeAudit({
    companyId: actor.companyId, userId: actor.sub, action: "CONTRACTOR_LICENCE_UPDATED", entity: "ContractorLicence", entityId: licence.id,
    meta: { contractorId: licence.contractorId, before: { number: current.number, validTo: current.validTo ? isoDay(current.validTo) : null, maxWorkers: current.maxWorkers }, after: { number: next.number, validTo: next.validTo ? isoDay(next.validTo) : null, maxWorkers: next.maxWorkers ?? null } },
  }, tx);
  return licence;
}

export async function verifyLicence(tx: Tx, actor: Actor, id: string) {
  const current = await lockLicence(tx, actor.companyId, id);
  if (current.verifiedAt) throw new ApiError(409, "This licence is already verified");
  const licence = await tx.contractorLicence.update({ where: { id: current.id }, data: { verifiedById: actor.sub, verifiedAt: new Date() } });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "CONTRACTOR_LICENCE_VERIFIED", entity: "ContractorLicence", entityId: licence.id, meta: { contractorId: licence.contractorId, kind: licence.kind, number: licence.number } }, tx);
  return licence;
}

export async function deleteLicence(tx: Tx, actor: Actor, id: string) {
  const current = await lockLicence(tx, actor.companyId, id);
  await tx.contractorLicence.delete({ where: { id: current.id } });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "CONTRACTOR_LICENCE_DELETED", entity: "ContractorLicence", entityId: current.id, meta: { contractorId: current.contractorId, kind: current.kind, number: current.number } }, tx);
}

// ---------- Challans ----------

export interface ChallanInput { kind: ChallanKind; month: string; amount: number; workerCount: number; challanRef: string; paidOn: Date }

/**
 * Submit (or, while not yet verified, resubmit) a provider's challan for a
 * month. The caller resolved the provider: from the portal session, or a
 * provider HR named.
 */
export async function submitChallan(tx: Tx, actor: Actor, contractorId: string, input: ChallanInput, today: Date) {
  const contractor = await tx.contractor.findFirst({ where: { id: contractorId, companyId: actor.companyId }, select: { id: true, name: true, isActive: true } });
  if (!contractor) throw new ApiError(404, "Contractor not found");
  if (!contractor.isActive) throw new ApiError(409, "This labour provider is inactive");
  const current = monthOf(today);
  if (input.month > current) throw new ApiError(400, "A challan cannot be for a future month");
  if (input.month < addMonths(current, -24)) throw new ApiError(400, "That month is too far back");
  if (input.paidOn.getTime() > today.getTime()) throw new ApiError(400, "The payment date cannot be in the future");
  if (input.paidOn.getTime() < monthStart(input.month).getTime()) throw new ApiError(400, "The payment date cannot be before the month it pays for");

  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`contractor-challan:${contractor.id}:${input.kind}:${input.month}`}))`;
  const existing = await tx.contractorChallan.findUnique({ where: { contractorId_kind_month: { contractorId: contractor.id, kind: input.kind, month: input.month } } });
  if (existing?.status === "VERIFIED") throw new ApiError(409, `The ${input.kind} challan for ${input.month} is already verified`);
  const data = { amount: input.amount, workerCount: input.workerCount, challanRef: input.challanRef, paidOn: input.paidOn, status: "SUBMITTED", verifiedById: null, verifiedAt: null, remarks: null, createdById: actor.sub };
  const challan = existing
    ? await tx.contractorChallan.update({ where: { id: existing.id }, data })
    : await tx.contractorChallan.create({ data: { companyId: actor.companyId, contractorId: contractor.id, kind: input.kind, month: input.month, ...data } });
  await writeAudit({
    companyId: actor.companyId, userId: actor.sub, action: existing ? "CONTRACTOR_CHALLAN_RESUBMITTED" : "CONTRACTOR_CHALLAN_SUBMITTED", entity: "ContractorChallan", entityId: challan.id,
    meta: { contractorId: contractor.id, kind: input.kind, month: input.month, challanRef: input.challanRef, workerCount: input.workerCount, previousStatus: existing?.status ?? null },
  }, tx);
  if (actor.role === "CONTRACTOR") {
    await notifyUsers(tx, await approverUserIds(tx, actor.companyId), { type: "INFO", title: `${contractor.name} submitted the ${input.kind} challan for ${input.month}`, body: "Verify it on the contractor compliance page", link: COMPLIANCE_LINK });
  }
  return challan;
}

/** HR verifies or rejects a submitted challan; the provider's login is told. */
export async function reviewChallan(tx: Tx, actor: Actor, id: string, decision: "VERIFY" | "REJECT", remarks?: string | null) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "ContractorChallan" WHERE id = ${id} AND "companyId" = ${actor.companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Challan not found");
  const challan = await tx.contractorChallan.findUniqueOrThrow({ where: { id } });
  if (challan.status !== "SUBMITTED") throw new ApiError(409, `This challan is already ${challan.status.toLowerCase()}`);
  if (challan.createdById === actor.sub) throw new ApiError(403, "You cannot verify a challan you recorded yourself");
  const note = remarks?.trim() || null;
  if (decision === "REJECT" && (!note || note.length < 5)) throw new ApiError(400, "Give the provider a reason for the rejection (at least 5 characters)");
  const status: ChallanStatus = decision === "VERIFY" ? "VERIFIED" : "REJECTED";
  const updated = await tx.contractorChallan.update({ where: { id }, data: { status, verifiedById: actor.sub, verifiedAt: new Date(), remarks: note } });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: `CONTRACTOR_CHALLAN_${status}`, entity: "ContractorChallan", entityId: id, meta: { contractorId: challan.contractorId, kind: challan.kind, month: challan.month, remarks: note } }, tx);
  const contractor = await tx.contractor.findUnique({ where: { id: challan.contractorId }, select: { userId: true, user: { select: { isActive: true } } } });
  if (contractor?.userId && contractor.user?.isActive) {
    await notifyUsers(tx, [contractor.userId], {
      type: "INFO", link: PORTAL_LINK,
      title: `${challan.kind} challan for ${challan.month} ${status === "VERIFIED" ? "verified" : "rejected"}`,
      body: status === "REJECTED" ? note : null,
    });
  }
  return updated;
}

export function challanView(challan: ContractorChallan, extra: { contractorName?: string; rosterSize?: number | null } = {}) {
  return {
    id: challan.id, contractorId: challan.contractorId, contractorName: extra.contractorName ?? null, kind: challan.kind, month: challan.month,
    amount: Number(challan.amount.toString()), workerCount: challan.workerCount, rosterSize: extra.rosterSize ?? null,
    challanRef: challan.challanRef, paidOn: isoDay(challan.paidOn), status: challan.status, remarks: challan.remarks,
    verifiedAt: challan.verifiedAt, submittedAt: challan.updatedAt, dueOn: isoDay(challanDueDate(challan.month)),
    late: challan.paidOn.getTime() > challanDueDate(challan.month).getTime(),
    // Proof uploaded through /api/documents (ownerKind CONTRACTOR, challanId).
    documentId: challan.documentId,
  };
}
