import type { ApprovalRequest, AssetRecoveryStatus, PermissionScope, Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "./db";
import { ApiError } from "./errors";
import { startApproval } from "./approvals";
import { writeAudit } from "./audit";
import { notifyEmployee } from "./notify";
import { plantIdsFor } from "./plant-scope";

/**
 * Asset register, issue / return and asset recovery.
 *
 *   IN_STOCK --issue--> ASSIGNED --return GOOD/FAIR--> IN_STOCK
 *                                --return DAMAGED----> IN_REPAIR  (+ recovery proposal)
 *                                --lost / not returned--> LOST    (+ recovery proposal)
 *   IN_STOCK <-> IN_REPAIR (repair / restock), LOST -> IN_STOCK (found),
 *   anything not ASSIGNED -> DISPOSED. `isAssigned` mirrors status ASSIGNED.
 *
 * Recovery is never a full-value automatic deduction. The figure is
 *
 *   book value on the recovery date (after depreciation, never below salvage)
 *   x condition factor (policy, by condition at return)
 *   capped at maxRecoveryPercentOfBookValue % of book value and maxRecoveryAmount,
 *
 * and only when the minimum-service rule allows it (see AssetPolicy below).
 * HR may propose a LOWER amount (with a note), never more than that cap. The
 * proposal is PENDING until the approval engine (module ASSET_RECOVERY)
 * approves it; only APPROVED recoveries are deducted, in the full & final
 * settlement, where they become RECOVERED when the settlement is paid or the
 * repayment is recorded.
 *
 *   PENDING --approve--> APPROVED --F&F paid / recovered--> RECOVERED
 *           --reject---> REJECTED
 *           --cancel---> CANCELLED (requester or ADMIN, through the engine)
 *   APPROVED --waive (reason)--> WAIVED (not while linked to a settlement)
 */

type Tx = Prisma.TransactionClient;
type Client = Tx | typeof db;

export const ASSET_STATUSES = ["IN_STOCK", "ASSIGNED", "IN_REPAIR", "LOST", "DISPOSED"] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];
export const DEPRECIATION_METHODS = ["NONE", "SLM", "WDV"] as const;
export type DepreciationMethod = (typeof DEPRECIATION_METHODS)[number];
/** Register / issue condition. */
export const ASSET_CONDITIONS = ["NEW", "GOOD", "FAIR", "DAMAGED"] as const;
export const ISSUE_CONDITIONS = ["NEW", "GOOD", "FAIR"] as const;
/** Condition at return; LOST and NOT_RETURNED close the issue without the asset. */
export const RETURN_CONDITIONS = ["GOOD", "FAIR", "DAMAGED", "LOST", "NOT_RETURNED"] as const;
export type ReturnCondition = (typeof RETURN_CONDITIONS)[number];
/** Conditions that are loss or damage (not ordinary wear). */
export const LOSS_CONDITIONS: readonly ReturnCondition[] = ["DAMAGED", "LOST", "NOT_RETURNED"];
/** Recoveries still open (the partial unique index AssetRecovery_one_open covers these). */
export const OPEN_RECOVERY_STATUSES = ["PENDING", "APPROVED"] as const satisfies readonly AssetRecoveryStatus[];

export const ASSET_STATUS_LABELS: Record<AssetStatus, string> = { IN_STOCK: "In stock", ASSIGNED: "Assigned", IN_REPAIR: "In repair", LOST: "Lost", DISPOSED: "Disposed" };
export const RECOVERY_STATUS_LABELS: Record<AssetRecoveryStatus, string> = {
  PENDING: "Awaiting approval", APPROVED: "Approved, to recover in F&F", REJECTED: "Rejected", RECOVERED: "Recovered", WAIVED: "Waived", CANCELLED: "Cancelled",
};
export const RECOVERY_ENTITY = "AssetRecovery";
export const RECOVERY_MODULE = "ASSET_RECOVERY";

// ---------- Policy (CompanySettings.assetPolicyJson) ----------

/**
 * BOOK_VALUE: recover book value x condition factor for any condition.
 * LOSS_ONLY:  the same, but only for DAMAGED, LOST and NOT_RETURNED (ordinary
 *             wear, i.e. FAIR, is never charged).
 * NONE:       never recover.
 */
export const RECOVERY_RULES = ["BOOK_VALUE", "LOSS_ONLY", "NONE"] as const;
export type RecoveryRule = (typeof RECOVERY_RULES)[number];

const factor = z.number().min(0).max(1).multipleOf(0.01);
const conditionFactorsSchema = z.object({
  GOOD: factor.default(0),
  FAIR: factor.default(0.25),
  DAMAGED: factor.default(0.6),
  LOST: factor.default(1),
  NOT_RETURNED: factor.default(1),
});

/**
 * CompanySettings.assetPolicyJson. Every field is optional; defaults:
 *
 *   minServiceMonths: 6            completed months from joining to the last
 *                                  working day (or today while employed)
 *   belowMinService: "BOOK_VALUE"  rule while service < minServiceMonths
 *   atOrAboveMinService: "LOSS_ONLY" rule once service >= minServiceMonths
 *                                  (wear is not charged; loss / damage is)
 *   conditionFactors: { GOOD: 0, FAIR: 0.25, DAMAGED: 0.6, LOST: 1, NOT_RETURNED: 1 }
 *                                  share of book value, 0..1 in steps of 0.01
 *   maxRecoveryPercentOfBookValue: 100   cap as % of book value (0..100)
 *   maxRecoveryAmount: null        absolute cap per recovery in INR (null = none)
 *   wdvResidualPercent: 5          WDV only: residual value (% of cost) used to
 *                                  derive the rate when no salvage value is set
 *                                  (Companies Act, Schedule II residual 5%)
 */
export const assetPolicySchema = z.object({
  minServiceMonths: z.number().int().min(0).max(240).default(6),
  belowMinService: z.enum(RECOVERY_RULES).default("BOOK_VALUE"),
  atOrAboveMinService: z.enum(RECOVERY_RULES).default("LOSS_ONLY"),
  conditionFactors: conditionFactorsSchema.prefault({}),
  maxRecoveryPercentOfBookValue: z.number().min(0).max(100).default(100),
  maxRecoveryAmount: z.number().positive().max(99999999).nullable().default(null),
  wdvResidualPercent: z.number().min(0.01).max(99).default(5),
});
export type AssetPolicy = z.infer<typeof assetPolicySchema>;
export const DEFAULT_ASSET_POLICY: AssetPolicy = assetPolicySchema.parse({});

/** Policy from the raw stored JSON; a malformed value falls back to the defaults (flagged in the working). */
export function readAssetPolicy(raw: unknown): { policy: AssetPolicy; source: "settings" | "default" | "default (stored policy invalid)" } {
  if (raw == null) return { policy: DEFAULT_ASSET_POLICY, source: "default" };
  const parsed = assetPolicySchema.safeParse(raw);
  return parsed.success ? { policy: parsed.data, source: "settings" } : { policy: DEFAULT_ASSET_POLICY, source: "default (stored policy invalid)" };
}

export async function loadAssetPolicy(client: Pick<Tx, "companySettings">, companyId: string) {
  const settings = await client.companySettings.findUnique({ where: { companyId }, select: { assetPolicyJson: true } });
  return readAssetPolicy(settings?.assetPolicyJson);
}

// ---------- Book value ----------

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const inr = (n: number) => `INR ${n.toFixed(2)}`;

/**
 * Completed calendar months from `from` to `to` (dates compared in UTC):
 * 15 Jan -> 14 Mar = 1, 15 Jan -> 15 Mar = 2. Never negative.
 */
export function completedMonths(from: Date, to: Date): number {
  if (to.getTime() <= from.getTime()) return 0;
  let months = (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + (to.getUTCMonth() - from.getUTCMonth());
  if (to.getUTCDate() < from.getUTCDate()) months -= 1;
  return Math.max(0, months);
}

/** Completed months of service; the last working day counts as served (1 Jan -> 30 Jun = 6). */
export function serviceMonths(dateOfJoining: Date, lastDay: Date): number {
  return completedMonths(dateOfJoining, new Date(lastDay.getTime() + 86400000));
}

type Numeric = number | string | Prisma.Decimal | null | undefined;
const num = (v: Numeric): number | null => (v == null ? null : Number(v.toString()));

export interface BookValueAsset {
  purchaseCost: Numeric;
  purchaseDate?: Date | null;
  /** Used for the age when no purchase date is recorded. */
  createdAt?: Date | null;
  depreciationMethod: string;
  usefulLifeMonths?: number | null;
  salvageValue?: Numeric;
}

export interface BookValue {
  value: number;
  cost: number | null;
  salvage: number;
  method: DepreciationMethod;
  ageMonths: number;
  /** WDV: annual rate derived from life and salvage (0..1). */
  annualRate?: number;
  working: string;
}

/**
 * Book value on `on`, by whole months of age (from the purchase date, else the
 * date the asset was registered):
 *
 *   NONE: cost.
 *   SLM:  cost - (cost - salvage) x min(age, life) / life.
 *   WDV:  rate r = 1 - (residual / cost) ^ (12 / life) a year, where residual is
 *         the salvage value, or wdvResidualPercent % of cost when no salvage is
 *         set; value = cost x (1 - r) ^ (age / 12) = cost x (residual / cost) ^ (age / life).
 *
 * At or after the end of the useful life both methods carry the asset at its
 * salvage value. The result is never below salvage, never negative and never
 * above cost. No cost recorded -> 0 (nothing can be recovered). SLM / WDV
 * without a useful life are not depreciated (working says so).
 */
export function bookValue(asset: BookValueAsset, on: Date, options: { wdvResidualPercent?: number } = {}): BookValue {
  const cost = num(asset.purchaseCost);
  const method: DepreciationMethod = (DEPRECIATION_METHODS as readonly string[]).includes(asset.depreciationMethod) ? (asset.depreciationMethod as DepreciationMethod) : "NONE";
  const since = asset.purchaseDate ?? asset.createdAt ?? null;
  const ageMonths = since ? completedMonths(since, on) : 0;
  const sinceText = since ? `${ageMonths} completed month(s) since ${asset.purchaseDate ? "purchase" : "registration"} on ${iso(since)}` : "no purchase date: age 0";
  if (cost == null || !(cost > 0)) return { value: 0, cost: cost ?? null, salvage: 0, method, ageMonths, working: "No purchase cost recorded: book value 0, nothing to recover" };
  const salvage = Math.min(Math.max(num(asset.salvageValue) ?? 0, 0), cost);
  const life = asset.usefulLifeMonths && asset.usefulLifeMonths > 0 ? asset.usefulLifeMonths : null;
  if (method === "NONE") return { value: round2(cost), cost, salvage, method, ageMonths, working: `Not depreciated: cost ${inr(cost)}` };
  if (!life) return { value: round2(cost), cost, salvage, method, ageMonths, working: `${method} without a useful life: not depreciated, cost ${inr(cost)}` };
  if (ageMonths >= life) return { value: round2(salvage), cost, salvage, method, ageMonths, ...(method === "WDV" ? { annualRate: wdvRate(cost, salvage, life, options.wdvResidualPercent) } : {}),
    working: `${method}: ${sinceText}, at or past the useful life of ${life} month(s): salvage value ${inr(salvage)}` };
  if (method === "SLM") {
    const depreciation = ((cost - salvage) * ageMonths) / life;
    const value = round2(Math.max(salvage, cost - depreciation));
    return { value, cost, salvage, method, ageMonths, working: `SLM: cost ${inr(cost)} - (cost - salvage ${inr(salvage)}) x ${ageMonths}/${life} month(s) = ${inr(value)} (${sinceText})` };
  }
  const residual = wdvResidual(cost, salvage, options.wdvResidualPercent);
  const rate = wdvRate(cost, salvage, life, options.wdvResidualPercent);
  const value = round2(Math.min(cost, Math.max(salvage, cost * Math.pow(residual / cost, ageMonths / life))));
  return { value, cost, salvage, method, ageMonths, annualRate: rate,
    working: `WDV: rate ${(rate * 100).toFixed(2)}% a year (1 - (${inr(residual)} / ${inr(cost)}) ^ (12 / ${life})); cost ${inr(cost)} x (1 - rate) ^ (${ageMonths} / 12) = ${inr(value)} (${sinceText}; never below salvage ${inr(salvage)})` };
}

function wdvResidual(cost: number, salvage: number, residualPercent = DEFAULT_ASSET_POLICY.wdvResidualPercent) {
  return salvage > 0 ? salvage : (cost * residualPercent) / 100;
}

/** Annual WDV rate (0..1, 4 decimals) that writes cost down to the residual over the life. */
export function wdvRate(cost: number, salvage: number, lifeMonths: number, residualPercent?: number): number {
  if (!(cost > 0) || !(lifeMonths > 0)) return 0;
  const residual = wdvResidual(cost, salvage, residualPercent);
  if (residual >= cost) return 0;
  return Math.round((1 - Math.pow(residual / cost, 12 / lifeMonths)) * 10000) / 10000;
}

// ---------- Recovery working ----------

const CONDITION_RANK: Record<string, number> = { NEW: 0, GOOD: 0, FAIR: 1, DAMAGED: 2, LOST: 3, NOT_RETURNED: 3 };

export interface RecoveryInput {
  policy: AssetPolicy;
  asset: BookValueAsset;
  condition: ReturnCondition;
  conditionAtIssue?: string | null;
  dateOfJoining: Date;
  /** Last working day, or today while the employee is still employed. */
  serviceEnd: Date;
  /** Valuation date (today). */
  on: Date;
}

export interface RecoveryWorking {
  serviceMonths: number;
  minServiceMonths: number;
  belowMinService: boolean;
  rule: RecoveryRule;
  condition: ReturnCondition;
  conditionAtIssue: string | null;
  eligible: boolean;
  bookValue: BookValue;
  conditionFactor: number;
  /** book value x factor */
  raw: number;
  percentCap: number;
  amountCap: number | null;
  /** The most that may be proposed (0 when not eligible). */
  cap: number;
  lines: string[];
}

/**
 * The most that may be recovered for one asset issue, with its working.
 * Not eligible (cap 0) when: the rule for the service band is NONE; the rule
 * is LOSS_ONLY and the condition is ordinary wear; or a returned asset is no
 * worse than it was when issued.
 */
export function recoveryWorking(input: RecoveryInput): RecoveryWorking {
  const { policy, condition } = input;
  const months = serviceMonths(input.dateOfJoining, input.serviceEnd);
  const below = months < policy.minServiceMonths;
  const rule = below ? policy.belowMinService : policy.atOrAboveMinService;
  const bv = bookValue(input.asset, input.on, { wdvResidualPercent: policy.wdvResidualPercent });
  const conditionFactor = policy.conditionFactors[condition];
  const issued = input.conditionAtIssue ?? null;
  const lines = [
    `Service ${months} completed month(s) from ${iso(input.dateOfJoining)} to ${iso(input.serviceEnd)}: ${below ? "below" : "at or above"} the minimum of ${policy.minServiceMonths} month(s), rule ${rule}`,
    `Book value on ${iso(input.on)}: ${bv.working}`,
  ];
  let eligible = true;
  if (rule === "NONE") {
    eligible = false;
    lines.push(`No recovery ${below ? "below" : "at or above"} the minimum service under the asset policy`);
  } else if (rule === "LOSS_ONLY" && !LOSS_CONDITIONS.includes(condition)) {
    eligible = false;
    lines.push(`Condition ${condition} is ordinary wear: only damage or loss is recovered at this service`);
  } else if (issued && !["LOST", "NOT_RETURNED"].includes(condition) && (CONDITION_RANK[condition] ?? 0) <= (CONDITION_RANK[issued] ?? 0)) {
    eligible = false;
    lines.push(`Returned ${condition}, issued ${issued}: no deterioration since issue`);
  }
  const raw = round2(bv.value * conditionFactor);
  const percentCap = round2((bv.value * policy.maxRecoveryPercentOfBookValue) / 100);
  const amountCap = policy.maxRecoveryAmount ?? null;
  const cap = eligible ? round2(Math.max(0, Math.min(raw, percentCap, amountCap ?? Number.POSITIVE_INFINITY))) : 0;
  if (eligible) {
    lines.push(`Condition ${condition}: factor ${conditionFactor.toFixed(2)} x book value ${inr(bv.value)} = ${inr(raw)}`);
    lines.push(`Capped at ${policy.maxRecoveryPercentOfBookValue}% of book value (${inr(percentCap)})${amountCap != null ? ` and ${inr(amountCap)}` : ""}: at most ${inr(cap)}`);
  }
  return {
    serviceMonths: months, minServiceMonths: policy.minServiceMonths, belowMinService: below, rule, condition, conditionAtIssue: issued,
    eligible, bookValue: bv, conditionFactor, raw, percentCap, amountCap, cap, lines,
  };
}

/** HR may propose the cap or less (with a note), never more, never zero. */
export function assertProposedAmount(amount: number, cap: number, note?: string | null) {
  if (!(cap > 0)) throw new ApiError(409, "Nothing is recoverable for this asset under the asset policy");
  if (!(amount > 0)) throw new ApiError(400, "Propose an amount above zero, or do not raise a recovery");
  if (Math.round(amount * 100) > Math.round(cap * 100)) throw new ApiError(409, `The recovery cannot exceed the computed ${inr(cap)}`);
  if (Math.round(amount * 100) < Math.round(cap * 100) && !note?.trim()) throw new ApiError(400, `Add a note for proposing less than the computed ${inr(cap)}`);
}

// ---------- Register input ----------

const money = z.number().nonnegative().max(99999999).multipleOf(0.01);
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional().transform((v) => (v ? v : null));
const dateOnly = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-([0-2]\d|3[01])$/, "Date must be in YYYY-MM-DD format");

/** Asset register fields (create; `.partial()` for edits). Status changes go through the actions. */
export const assetInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  category: z.string().trim().min(1).max(60),
  assetTag: optionalText(60),
  serialNumber: optionalText(80),
  purchaseDate: dateOnly.nullable().optional(),
  purchaseCost: money.nullable().optional(),
  depreciationMethod: z.enum(DEPRECIATION_METHODS).default("NONE"),
  usefulLifeMonths: z.number().int().min(1).max(600).nullable().optional(),
  salvageValue: money.nullable().optional(),
  locationId: z.string().trim().min(1).max(64).nullable().optional(),
  condition: z.enum(ASSET_CONDITIONS).nullable().optional(),
});
export type AssetInput = z.infer<typeof assetInputSchema>;

/** Cross-field checks on the merged record; null when valid. */
export function assetInputError(a: { purchaseCost?: Numeric; depreciationMethod?: string | null; usefulLifeMonths?: number | null; salvageValue?: Numeric; purchaseDate?: Date | string | null }, today: Date): string | null {
  const cost = num(a.purchaseCost), salvage = num(a.salvageValue);
  if (a.depreciationMethod === "SLM" || a.depreciationMethod === "WDV") {
    if (!(cost != null && cost > 0)) return `${a.depreciationMethod} depreciation needs the purchase cost`;
    if (!a.usefulLifeMonths) return `${a.depreciationMethod} depreciation needs the useful life in months`;
  }
  if (salvage != null && salvage > 0 && (cost == null || salvage > cost)) return "Salvage value cannot be more than the purchase cost";
  const date = typeof a.purchaseDate === "string" ? new Date(`${a.purchaseDate}T00:00:00.000Z`) : a.purchaseDate;
  if (date && date.getTime() > today.getTime()) return "Purchase date cannot be in the future";
  return null;
}

// ---------- Scoping ----------

type ScopeSession = { companyId: string; role: string; sub: string; employeeId?: string | null };
const NO_ASSET: Prisma.AssetWhereInput = { id: { in: [] } };

/**
 * Asset where-fragment for an assets.* scope (always includes companyId).
 * COMPANY / PLANT: assets at the session's plants (all when unrestricted;
 * a PLANT-scoped user without plant rows gets their own plant). OWN / TEAM:
 * assets currently issued to the user (and their direct reports).
 */
export async function assetWhere(session: ScopeSession, scope: PermissionScope): Promise<Prisma.AssetWhereInput> {
  const base = { companyId: session.companyId };
  const me = session.employeeId ?? null;
  switch (scope) {
    case "NONE":
      return NO_ASSET;
    case "OWN":
      return me ? { ...base, assignments: { some: { returnedAt: null, employeeId: me } } } : NO_ASSET;
    case "TEAM":
      return me ? { ...base, assignments: { some: { returnedAt: null, employee: { companyId: session.companyId, OR: [{ id: me }, { managerId: me }] } } } } : NO_ASSET;
    case "PLANT":
    case "COMPANY": {
      const ids = await allowedLocationIds(session, scope);
      return ids ? { ...base, locationId: { in: ids } } : base;
    }
  }
}

/**
 * Plants an org-scoped (PLANT / COMPANY) user may register assets at: null =
 * any (and assets without a plant); otherwise the listed plants only.
 */
export async function allowedLocationIds(session: ScopeSession, scope: PermissionScope): Promise<string[] | null> {
  if (scope === "NONE" || scope === "OWN" || scope === "TEAM") return [];
  const ids = await plantIdsFor(session as Parameters<typeof plantIdsFor>[0]);
  if (ids) return ids;
  if (scope === "COMPANY") return null;
  const me = session.employeeId ?? null;
  if (!me) return [];
  const own = await db.employee.findFirst({ where: { id: me, companyId: session.companyId }, select: { locationId: true } });
  return own?.locationId ? [own.locationId] : [];
}

/** Lock an asset row of the company and return it (404 when missing or outside the scope fragment). */
export async function lockAsset(tx: Tx, where: Prisma.AssetWhereInput, id: string) {
  const asset = await tx.asset.findFirst({ where: { AND: [where, { id }] }, select: { id: true } });
  if (!asset) throw new ApiError(404, "Asset not found");
  await tx.$queryRaw`SELECT id FROM "Asset" WHERE id = ${id} FOR UPDATE`;
  return tx.asset.findUniqueOrThrow({ where: { id } });
}

// ---------- Recovery proposal ----------

export interface ProposeInput {
  companyId: string;
  actorUserId: string;
  assignmentId: string;
  condition: ReturnCondition;
  /** Defaults to the computed cap. */
  proposedAmount?: number | null;
  note?: string | null;
  reason?: string | null;
  /** Valuation date (company today). */
  today: Date;
}

const DEFAULT_REASONS: Record<ReturnCondition, string> = {
  GOOD: "Returned in good condition", FAIR: "Returned with wear", DAMAGED: "Returned damaged", LOST: "Asset lost", NOT_RETURNED: "Asset not returned",
};

/** The working for an asset issue, without creating anything. */
export async function workingForAssignment(tx: Client, companyId: string, assignmentId: string, condition: ReturnCondition, today: Date) {
  const assignment = await tx.assetAssignment.findFirst({
    where: { id: assignmentId, asset: { companyId } },
    include: { asset: true, employee: { select: { id: true, companyId: true, employeeCode: true, firstName: true, lastName: true, dateOfJoining: true, dateOfLeaving: true, locationId: true } } },
  });
  if (!assignment || assignment.employee.companyId !== companyId) throw new ApiError(404, "Asset issue not found");
  const { policy, source } = await loadAssetPolicy(tx as Tx, companyId);
  const leaving = assignment.employee.dateOfLeaving;
  const serviceEnd = leaving && leaving.getTime() <= today.getTime() ? leaving : today;
  const working = recoveryWorking({ policy, asset: assignment.asset, condition, conditionAtIssue: assignment.conditionAtIssue ?? assignment.condition, dateOfJoining: assignment.employee.dateOfJoining, serviceEnd, on: today });
  return { assignment, policy, policySource: source, working };
}

/**
 * Raise a PENDING recovery for a closed (or closing) asset issue and open its
 * ASSET_RECOVERY approval, inside the caller's transaction. Returns null (and
 * creates nothing) when the policy makes nothing recoverable and no amount
 * was asked for.
 */
export async function proposeRecovery(tx: Tx, input: ProposeInput) {
  const { assignment, policy, policySource, working } = await workingForAssignment(tx, input.companyId, input.assignmentId, input.condition, input.today);
  if (working.cap <= 0 && input.proposedAmount == null) return { recovery: null, working };
  const amount = input.proposedAmount ?? working.cap;
  assertProposedAmount(amount, working.cap, input.note);
  const closed = await tx.assetRecovery.findFirst({ where: { companyId: input.companyId, assignmentId: assignment.id, status: { in: ["RECOVERED", "WAIVED"] } }, select: { status: true } });
  if (closed) throw new ApiError(409, `A recovery for this asset issue was already ${closed.status.toLowerCase()}`);
  let recovery;
  try {
    recovery = await tx.assetRecovery.create({
      data: {
        companyId: input.companyId, assetId: assignment.assetId, assignmentId: assignment.id, employeeId: assignment.employeeId,
        reason: input.reason?.trim() || DEFAULT_REASONS[input.condition],
        serviceMonths: working.serviceMonths, bookValue: working.bookValue.value, conditionFactor: working.conditionFactor,
        proposedAmount: amount,
        workingJson: { ...working, policy, policySource, proposedAmount: amount, lowered: Math.round(amount * 100) < Math.round(working.cap * 100), valuedOn: iso(input.today) } as unknown as Prisma.InputJsonObject,
        note: input.note?.trim() || null, requestedById: input.actorUserId,
      },
    });
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") throw new ApiError(409, "This asset issue already has an open recovery");
    throw error;
  }
  const approval = await startApproval(tx, {
    companyId: input.companyId, module: RECOVERY_MODULE, entityType: RECOVERY_ENTITY, entityId: recovery.id,
    title: `Asset recovery: ${assignment.asset.name}${assignment.asset.assetTag ? ` (${assignment.asset.assetTag})` : ""} - ${assignment.employee.employeeCode}`,
    requesterUserId: input.actorUserId, subjectEmployeeId: assignment.employeeId, amount,
  });
  recovery = await tx.assetRecovery.update({ where: { id: recovery.id }, data: { approvalRequestId: approval.id } });
  await writeAudit({ companyId: input.companyId, userId: input.actorUserId, action: "ASSET_RECOVERY_PROPOSED", entity: RECOVERY_ENTITY, entityId: recovery.id,
    meta: { assetId: assignment.assetId, assignmentId: assignment.id, employeeId: assignment.employeeId, condition: input.condition, cap: working.cap, proposedAmount: amount, approvalRequestId: approval.id } }, tx);
  return { recovery, working };
}

// ---------- Approval outcome (handler: src/lib/handlers/asset-recovery.ts) ----------

type Outcome = "APPROVED" | "REJECTED" | "CANCELLED";

async function actorOf(tx: Tx, request: ApprovalRequest, decision: Outcome) {
  const action = await tx.approvalAction.findFirst({ where: { requestId: request.id, decision }, orderBy: { createdAt: "desc" }, select: { actorUserId: true } });
  return action?.actorUserId ?? null;
}

/** ASSET_RECOVERY finished: approved -> APPROVED (approvedAmount = proposed), rejected -> REJECTED, cancelled -> CANCELLED. */
export async function applyRecoveryOutcome(tx: Tx, request: ApprovalRequest, outcome: Outcome) {
  const recovery = await tx.assetRecovery.findFirst({ where: { id: request.entityId, companyId: request.companyId } });
  if (!recovery || recovery.approvalRequestId !== request.id || recovery.status !== "PENDING") {
    if (outcome === "APPROVED") throw new ApiError(409, "This asset recovery is no longer waiting for this approval");
    return;
  }
  const actorUserId = await actorOf(tx, request, outcome);
  await tx.assetRecovery.update({
    where: { id: recovery.id },
    data: outcome === "APPROVED" ? { status: "APPROVED", approvedAmount: recovery.proposedAmount } : { status: outcome },
  });
  if (outcome === "APPROVED")
    await notifyEmployee(tx, recovery.companyId, recovery.employeeId, { type: "INFO", title: "An asset recovery was approved; it will be settled in your full and final settlement", link: "/assets" });
  await writeAudit({ companyId: recovery.companyId, userId: actorUserId ?? undefined, action: `ASSET_RECOVERY_${outcome}`, entity: RECOVERY_ENTITY, entityId: recovery.id,
    meta: { approvalRequestId: request.id, ...(outcome === "APPROVED" ? { approvedAmount: Number(recovery.proposedAmount) } : {}) } }, tx);
}

// ---------- Full & final ----------

export interface FnfAssets {
  /** Asset issues still open: preparation is refused until each is returned or written off. */
  unreturned: { assignmentId: string; assetId: string; name: string; assetTag: string | null; assignedAt: string; dueBackOn: string | null }[];
  /** APPROVED recoveries not yet linked to a settlement: deducted as assetRecovery. */
  recoveries: { id: string; assetId: string; name: string; assetTag: string | null; reason: string; amount: number; workingLines: string[] }[];
  /** Recoveries still awaiting approval: decide or cancel them before preparing. */
  pending: { id: string; assetId: string; name: string; assetTag: string | null; reason: string; proposedAmount: number }[];
  /** Sum of the approved recoveries. */
  amount: number;
  working: string;
}

/** Unreturned assets and recoveries for the F&F of an employee (read-only). */
export async function fnfAssets(client: Client, companyId: string, employeeId: string): Promise<FnfAssets> {
  const tx = client as Tx;
  // Sequential: the client may be an interactive transaction.
  const open = await tx.assetAssignment.findMany({ where: { employeeId, returnedAt: null, asset: { companyId } }, include: { asset: { select: { name: true, assetTag: true } } }, orderBy: { assignedAt: "asc" } });
  const rows = await tx.assetRecovery.findMany({ where: { companyId, employeeId, OR: [{ status: "PENDING" }, { status: "APPROVED", exitCaseId: null }] }, orderBy: { createdAt: "asc" } });
  const assets = new Map((await tx.asset.findMany({ where: { companyId, id: { in: rows.map((r) => r.assetId) } }, select: { id: true, name: true, assetTag: true } })).map((a) => [a.id, a]));
  const label = (assetId: string) => ({ name: assets.get(assetId)?.name ?? "Asset", assetTag: assets.get(assetId)?.assetTag ?? null });
  const linesOf = (json: Prisma.JsonValue) => (json && typeof json === "object" && !Array.isArray(json) && Array.isArray((json as { lines?: unknown }).lines) ? ((json as { lines: unknown[] }).lines.map(String)) : []);
  const recoveries = rows.filter((r) => r.status === "APPROVED").map((r) => ({ id: r.id, assetId: r.assetId, ...label(r.assetId), reason: r.reason, amount: Number(r.approvedAmount ?? r.proposedAmount), workingLines: linesOf(r.workingJson) }));
  const pending = rows.filter((r) => r.status === "PENDING").map((r) => ({ id: r.id, assetId: r.assetId, ...label(r.assetId), reason: r.reason, proposedAmount: Number(r.proposedAmount) }));
  const amount = recoveries.reduce((sum, r) => sum + Math.round(r.amount * 100), 0) / 100;
  const parts = [
    recoveries.length ? `${recoveries.length} approved asset recovery(ies) ${inr(amount)} deducted` : "No approved asset recovery",
    ...(pending.length ? [`${pending.length} awaiting approval (decide before preparing)`] : []),
    ...(open.length ? [`${open.length} asset(s) not returned (return or write off before clearance)`] : []),
  ];
  return {
    unreturned: open.map((a) => ({ assignmentId: a.id, assetId: a.assetId, name: a.asset.name, assetTag: a.asset.assetTag, assignedAt: a.assignedAt.toISOString(), dueBackOn: a.dueBackOn ? iso(a.dueBackOn) : null })),
    recoveries, pending, amount, working: parts.join("; "),
  };
}
