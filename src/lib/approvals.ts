import { Prisma, type ApprovalRequest, type ApproverType, type Role } from "@prisma/client";
import { db } from "./db";
import { ApiError } from "./errors";
import { writeAudit } from "./audit";
import { notifyUsers } from "./notify";
import { getApprovalHandler } from "./approval-handlers";
import { dateOnlyInTimeZone, isValidTimeZone } from "./utils";
import type { SessionPayload } from "./auth";

/**
 * Configurable approval engine.
 *
 * A module (offer, increment, separation...) calls `startApproval` inside the
 * transaction that creates its record. The first active ApprovalPolicy of the
 * company for that module (lowest `priority` first, then oldest) whose
 * conditions match is used; each step is resolved to concrete user ids right
 * then and snapshotted into `stepsJson`, so later changes to reporting lines
 * or policies never re-route a request already in flight. Delegations are
 * the one live input: they are checked when someone decides.
 *
 * Default chain: when the company has no matching active policy for the
 * module, one step decided by any active ADMIN or HR user is used
 * (`DEFAULT_APPROVAL_STEPS`, `policyId` stays null).
 *
 * Nothing is ever auto-approved. The requester (and the subject employee, when
 * one is named) is removed from every step; a step left with nobody is marked
 * `skipped`; if every step is skipped the chain falls back to the company's
 * other active ADMIN users (recorded as `fallback: "ADMIN"`), and with none of
 * those the submission is refused (409).
 */

type Tx = Prisma.TransactionClient;
type Client = Tx | typeof db;

export const APPROVAL_MODULES = {
  RECRUITMENT_REQUISITION: "Recruitment requisition",
  OFFER: "Offer letter",
  INCREMENT: "Increment",
  SALARY_HOLD: "Salary hold",
  SALARY_RELEASE: "Salary release",
  SEPARATION: "Separation",
  ABSCONDING: "Absconding",
  ATTENDANCE_LOCK: "Attendance lock",
  ATTENDANCE_UNLOCK: "Attendance unlock",
  ASSET_RECOVERY: "Asset recovery",
  DISCIPLINARY_ACTION: "Disciplinary action",
  STATUTORY_RULE_PUBLISH: "Statutory rule publish",
  LEAVE_ENCASHMENT: "Leave encashment",
  FULL_AND_FINAL: "Full and final settlement",
  FORM16_RELEASE: "Form 16 release",
  VISITOR_PASS: "Visitor pass",
  CANTEEN_POLICY: "Canteen policy",
  SHIFT_SWAP: "Shift swap",
  ATTENDANCE_CORRECTION: "Attendance correction",
  REQUISITION_HIRE: "Hire against requisition",
  APPRAISAL: "Appraisal",
  TRAINING_NOMINATION: "Training nomination",
  VEHICLE_PASS: "Vehicle pass",
  BENEFIT_ENROLMENT: "Benefit enrolment",
} as const;
export type ApprovalModule = keyof typeof APPROVAL_MODULES;
export const APPROVAL_MODULE_LIST = Object.entries(APPROVAL_MODULES).map(([value, label]) => ({ value: value as ApprovalModule, label }));

export function isApprovalModule(value: unknown): value is ApprovalModule {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(APPROVAL_MODULES, value);
}

/**
 * Modules in the catalogue that nothing submits yet and that have no
 * decision handler. They stay valid keys (stored policies and requests keep
 * working) but the policy builder and the delegation form do not offer them.
 */
export const UNCONNECTED_MODULES: readonly ApprovalModule[] = ["STATUTORY_RULE_PUBLISH", "FULL_AND_FINAL", "ATTENDANCE_CORRECTION", "REQUISITION_HIRE"];
/** Modules a company can configure a policy (or a delegation) for. */
export const POLICY_MODULE_LIST = APPROVAL_MODULE_LIST.filter((m) => !UNCONNECTED_MODULES.includes(m.value));

export function isPolicyModule(value: unknown): value is ApprovalModule {
  return isApprovalModule(value) && !UNCONNECTED_MODULES.includes(value);
}

/** Roles that can receive delegated approvals: approvers, never plain employees or contractors. */
export const DELEGATE_ROLES = ["ADMIN", "HR", "MANAGER"] as const satisfies readonly Role[];

export function approvalModuleLabel(module: string): string {
  return isApprovalModule(module) ? APPROVAL_MODULES[module] : module.replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());
}

export const APPROVER_TYPE_LABELS: Record<ApproverType, string> = {
  REPORTING_MANAGER: "Reporting manager",
  SKIP_LEVEL_MANAGER: "Skip-level manager",
  DEPARTMENT_HEAD: "Department head",
  PLANT_HEAD: "Plant head",
  ROLE: "Everyone with a role",
  USER: "Specific user",
};

/** Roles a ROLE step may name. Contractor logins never approve. */
export const APPROVER_ROLES = ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] as const satisfies readonly Role[];

export interface PolicyStepInput {
  level: number;
  approverType: ApproverType;
  role?: Role | null;
  /** Internal: the default chain names two roles in one step. */
  roles?: Role[];
  userId?: string | null;
  slaHours?: number | null;
}

/** One entry of ApprovalRequest.stepsJson. */
export interface ResolvedStep {
  level: number;
  approverType: ApproverType;
  role: Role | null;
  roles?: Role[];
  userId: string | null;
  userIds: string[];
  slaHours: number | null;
  /** Nobody eligible at submission: the step is passed over. */
  skipped?: boolean;
  /** Added because no configured step had an eligible approver. */
  fallback?: "ADMIN";
  note?: string;
  /** Parties to the record (e.g. the colleague in a shift swap): never approvers of this request. */
  excludedUserIds?: string[];
}

/** Used when a company has no matching active policy for the module. */
export const DEFAULT_APPROVAL_STEPS: PolicyStepInput[] = [{ level: 1, approverType: "ROLE", role: null, roles: ["ADMIN", "HR"], slaHours: null }];

export type ApprovalSession = Pick<SessionPayload, "sub" | "role" | "companyId"> & { employeeId?: string | null };

type Numeric = number | string | Prisma.Decimal | null | undefined;
const num = (value: Numeric) => (value == null ? null : Number(value.toString()));

export interface PolicyConditions {
  minAmount?: Numeric; maxAmount?: Numeric; minDays?: Numeric; maxDays?: Numeric;
  locationId?: string | null; departmentId?: string | null;
}
export interface RequestFacts { amount?: number | null; days?: number | null; locationId?: string | null; departmentId?: string | null }

/**
 * Whether a policy's conditions accept a request. A null condition means
 * "any". A set condition needs the fact: a policy for "amount above 5 lakh"
 * does not match a request that carries no amount.
 */
export function policyMatches(policy: PolicyConditions, facts: RequestFacts): boolean {
  const inRange = (value: number | null | undefined, min: Numeric, max: Numeric) => {
    const lo = num(min), hi = num(max);
    if (lo == null && hi == null) return true;
    if (value == null || Number.isNaN(value)) return false;
    return (lo == null || value >= lo) && (hi == null || value <= hi);
  };
  if (!inRange(facts.amount, policy.minAmount, policy.maxAmount)) return false;
  if (!inRange(facts.days, policy.minDays, policy.maxDays)) return false;
  if (policy.locationId && policy.locationId !== facts.locationId) return false;
  if (policy.departmentId && policy.departmentId !== facts.departmentId) return false;
  return true;
}

/** First policy (already sorted by priority) whose conditions match. */
export function pickPolicy<P extends PolicyConditions>(policies: P[], facts: RequestFacts): P | null {
  return policies.find((policy) => policyMatches(policy, facts)) ?? null;
}

/** Shape problems in a policy's steps, or null when they are valid. */
export function validatePolicySteps(steps: PolicyStepInput[]): string | null {
  if (!steps.length) return "Add at least one approval step";
  if (steps.length > 10) return "A policy can have at most 10 steps";
  const levels = steps.map((step) => step.level).sort((a, b) => a - b);
  if (levels.some((level, index) => level !== index + 1)) return "Step levels must run 1, 2, 3... without gaps or repeats";
  for (const step of steps) {
    if (step.approverType === "ROLE" && !step.role) return `Level ${step.level}: choose a role`;
    if (step.approverType === "ROLE" && !(APPROVER_ROLES as readonly string[]).includes(step.role!)) return `Level ${step.level}: that role cannot approve`;
    if (step.approverType === "USER" && !step.userId) return `Level ${step.level}: choose a user`;
    if (step.slaHours != null && (!Number.isInteger(step.slaHours) || step.slaHours < 1 || step.slaHours > 24 * 90)) return `Level ${step.level}: SLA must be 1 to 2160 hours`;
  }
  return null;
}

/** Range problems in a policy's conditions, or null. */
export function validatePolicyConditions(policy: PolicyConditions): string | null {
  const pairs: [Numeric, Numeric, string][] = [[policy.minAmount, policy.maxAmount, "amount"], [policy.minDays, policy.maxDays, "days"]];
  for (const [min, max, label] of pairs) {
    const lo = num(min), hi = num(max);
    if ((lo != null && lo < 0) || (hi != null && hi < 0)) return `The ${label} range cannot be negative`;
    if (lo != null && hi != null && lo > hi) return `Minimum ${label} cannot be more than maximum ${label}`;
  }
  return null;
}

export function readSteps(json: Prisma.JsonValue): ResolvedStep[] {
  return Array.isArray(json) ? (json as unknown as ResolvedStep[]) : [];
}

/** Lowest level that has approvers, or null. */
export function firstActiveLevel(steps: ResolvedStep[]): number | null {
  return nextActiveLevel(steps, 0);
}

/** Next level after `after` that is not skipped, or null when the chain ends. */
export function nextActiveLevel(steps: ResolvedStep[], after: number): number | null {
  const next = steps.filter((step) => !step.skipped && step.level > after && step.userIds.length).sort((a, b) => a.level - b.level)[0];
  return next ? next.level : null;
}

export function stepAt(steps: ResolvedStep[], level: number): ResolvedStep | undefined {
  return steps.find((step) => step.level === level && !step.skipped);
}

interface ResolveContext {
  companyId: string;
  requesterUserId: string;
  /** Employee whose reporting line drives manager steps. */
  lineEmployeeId?: string | null;
  /** Explicit subject: their own login is never an approver either. */
  subjectUserId?: string | null;
  /** Other parties to the record who must not decide it. */
  excludedUserIds?: string[];
  locationId?: string | null;
  departmentId?: string | null;
}

type ChainClient = Pick<Tx, "employee" | "department" | "location" | "user">;

async function employeeUser(client: ChainClient, companyId: string, employeeId: string | null | undefined) {
  if (!employeeId) return null;
  const employee = await client.employee.findFirst({ where: { id: employeeId, companyId }, select: { userId: true } });
  return employee?.userId ?? null;
}

/**
 * Turn policy steps into concrete approver user ids. Only active, non-
 * contractor users of the same company count; the requester and the subject
 * are removed. Throws 409 when nobody at all can decide.
 */
export async function resolveChain(client: ChainClient, ctx: ResolveContext, steps: PolicyStepInput[]): Promise<ResolvedStep[]> {
  const line = ctx.lineEmployeeId
    ? await client.employee.findFirst({
        where: { id: ctx.lineEmployeeId, companyId: ctx.companyId },
        select: { managerId: true, manager: { select: { userId: true, companyId: true, managerId: true, manager: { select: { userId: true, companyId: true } } } } },
      })
    : null;
  const manager = line?.manager?.companyId === ctx.companyId ? line.manager : null;
  const skip = manager?.manager?.companyId === ctx.companyId ? manager.manager : null;
  const parties = [...new Set((ctx.excludedUserIds ?? []).filter((id) => !!id))];
  const excluded = new Set([ctx.requesterUserId, ctx.subjectUserId, ...parties].filter((id): id is string => !!id));

  const candidatesFor = async (step: PolicyStepInput): Promise<{ ids: string[]; note?: string }> => {
    switch (step.approverType) {
      case "REPORTING_MANAGER":
        return manager?.userId ? { ids: [manager.userId] } : { ids: [], note: "No reporting manager with a login" };
      case "SKIP_LEVEL_MANAGER":
        return skip?.userId ? { ids: [skip.userId] } : { ids: [], note: "No skip-level manager with a login" };
      case "DEPARTMENT_HEAD": {
        if (!ctx.departmentId) return { ids: [], note: "No department" };
        const department = await client.department.findFirst({ where: { id: ctx.departmentId, companyId: ctx.companyId }, select: { headEmployeeId: true } });
        const userId = await employeeUser(client, ctx.companyId, department?.headEmployeeId);
        return userId ? { ids: [userId] } : { ids: [], note: "Department has no head with a login" };
      }
      case "PLANT_HEAD": {
        if (!ctx.locationId) return { ids: [], note: "No plant" };
        const location = await client.location.findFirst({ where: { id: ctx.locationId, companyId: ctx.companyId }, select: { headEmployeeId: true } });
        const userId = await employeeUser(client, ctx.companyId, location?.headEmployeeId);
        return userId ? { ids: [userId] } : { ids: [], note: "Plant has no head with a login" };
      }
      case "ROLE": {
        const roles = (step.roles?.length ? step.roles : step.role ? [step.role] : []).filter((role) => role !== "CONTRACTOR");
        if (!roles.length) return { ids: [], note: "No role set" };
        const users = await client.user.findMany({ where: { companyId: ctx.companyId, isActive: true, role: { in: roles } }, select: { id: true }, orderBy: { createdAt: "asc" } });
        return { ids: users.map((user) => user.id) };
      }
      case "USER":
        return step.userId ? { ids: [step.userId] } : { ids: [], note: "No user set" };
    }
  };

  const raw = [];
  for (const step of [...steps].sort((a, b) => a.level - b.level)) raw.push({ step, ...(await candidatesFor(step)) });
  // One query decides eligibility for every candidate: active, same company, never a contractor login.
  const all = [...new Set(raw.flatMap((entry) => entry.ids))];
  const eligible = new Set(
    all.length
      ? (await client.user.findMany({ where: { id: { in: all }, companyId: ctx.companyId, isActive: true, role: { not: "CONTRACTOR" } }, select: { id: true } })).map((user) => user.id)
      : [],
  );

  const resolved: ResolvedStep[] = raw.map(({ step, ids, note }) => {
    const userIds = ids.filter((id) => eligible.has(id) && !excluded.has(id));
    const reason = userIds.length ? undefined : note ?? (ids.length ? "Only the requester or an inactive login was found" : "Nobody found");
    return {
      level: step.level,
      approverType: step.approverType,
      role: step.role ?? null,
      ...(step.roles?.length ? { roles: step.roles } : {}),
      userId: step.userId ?? null,
      userIds,
      slaHours: step.slaHours ?? null,
      ...(userIds.length ? {} : { skipped: true, note: reason }),
      ...(parties.length ? { excludedUserIds: parties } : {}),
    };
  });

  if (resolved.some((step) => !step.skipped)) return resolved;

  const admins = await client.user.findMany({ where: { companyId: ctx.companyId, isActive: true, role: "ADMIN", id: { notIn: [...excluded] } }, select: { id: true }, orderBy: { createdAt: "asc" } });
  if (!admins.length) throw new ApiError(409, "Nobody can approve this request: add another active administrator first");
  const lastLevel = resolved.reduce((max, step) => Math.max(max, step.level), 0);
  resolved.push({
    level: lastLevel + 1, approverType: "ROLE", role: "ADMIN", userId: null, userIds: admins.map((user) => user.id),
    slaHours: steps.find((step) => step.slaHours)?.slaHours ?? null, fallback: "ADMIN",
    note: "No configured approver was available, so company administrators decide",
    ...(parties.length ? { excludedUserIds: parties } : {}),
  });
  return resolved;
}

/** Today's calendar date in the company's timezone (delegations are date ranges). */
export async function companyToday(client: Pick<Tx, "company">, companyId: string): Promise<Date> {
  const company = await client.company.findUnique({ where: { id: companyId }, select: { timezone: true } });
  const zone = company?.timezone && isValidTimeZone(company.timezone) ? company.timezone : "Asia/Kolkata";
  return dateOnlyInTimeZone(new Date(), zone);
}

/** Users who receive another user's approvals today for a module (active delegations). */
async function delegatesOf(client: Pick<Tx, "approvalDelegation" | "user" | "company">, companyId: string, module: string, fromUserIds: string[]) {
  if (!fromUserIds.length) return [] as { fromUserId: string; toUserId: string }[];
  const today = await companyToday(client, companyId);
  const delegations = await client.approvalDelegation.findMany({
    where: { companyId, fromUserId: { in: fromUserIds }, startsOn: { lte: today }, endsOn: { gte: today }, OR: [{ module: null }, { module }] },
    select: { fromUserId: true, toUserId: true },
  });
  if (!delegations.length) return [];
  const active = new Set((await client.user.findMany({ where: { companyId, isActive: true, role: { in: [...DELEGATE_ROLES] }, id: { in: delegations.map((d) => d.toUserId) } }, select: { id: true } })).map((u) => u.id));
  return delegations.filter((d) => active.has(d.toUserId));
}

type ActionClient = Pick<Tx, "approvalAction">;

/** Users who already approved an earlier level of the request, directly or on someone's behalf (they never decide a later level). */
export async function priorApprovers(client: ActionClient, request: Pick<ApprovalRequest, "id" | "currentLevel">): Promise<Set<string>> {
  const actions = await client.approvalAction.findMany({ where: { requestId: request.id, decision: "APPROVED", level: { lt: request.currentLevel } }, select: { actorUserId: true, onBehalfOf: true } });
  return new Set(actions.flatMap((a) => [a.actorUserId, a.onBehalfOf].filter((id): id is string => !!id)));
}

/**
 * Approvers of a step who can still decide it: active, non-contractor, not a
 * party to the record and not someone who approved an earlier level. Empty
 * means the level is stuck (approver exited or deactivated, or only earlier
 * approvers are left): company administrators may then decide it instead.
 */
export async function remainingApprovers(client: Pick<Tx, "user">, companyId: string, step: ResolvedStep, prior: Set<string>): Promise<string[]> {
  const parties = new Set(step.excludedUserIds ?? []);
  const ids = step.userIds.filter((id) => !prior.has(id) && !parties.has(id));
  if (!ids.length) return [];
  const active = await client.user.findMany({ where: { companyId, isActive: true, role: { not: "CONTRACTOR" }, id: { in: ids } }, select: { id: true } });
  const set = new Set(active.map((u) => u.id));
  return ids.filter((id) => set.has(id));
}

/** Active administrators who may stand in for a stuck level (never the requester, the subject, a party or an earlier approver). */
async function fallbackAdmins(client: Pick<Tx, "user" | "employee">, request: Pick<ApprovalRequest, "companyId" | "requesterUserId" | "subjectEmployeeId">, step: ResolvedStep | undefined, prior: Set<string>): Promise<string[]> {
  const subjectUserId = request.subjectEmployeeId
    ? (await client.employee.findFirst({ where: { id: request.subjectEmployeeId, companyId: request.companyId }, select: { userId: true } }))?.userId ?? null
    : null;
  const skip = new Set([request.requesterUserId, subjectUserId, ...(step?.excludedUserIds ?? []), ...prior].filter((id): id is string => !!id));
  const admins = await client.user.findMany({ where: { companyId: request.companyId, isActive: true, role: "ADMIN" }, select: { id: true }, orderBy: { createdAt: "asc" } });
  return admins.map((u) => u.id).filter((id) => !skip.has(id));
}

const approvalLink = (id: string) => `/approvals?id=${encodeURIComponent(id)}`;
const clip = (text: string, max = 120) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

async function notifyLevel(tx: Tx, request: Pick<ApprovalRequest, "id" | "companyId" | "module" | "title" | "currentLevel" | "requesterUserId" | "subjectEmployeeId">, step: ResolvedStep, excluded: (string | null)[]) {
  const prior = await priorApprovers(tx, request);
  const remaining = await remainingApprovers(tx, request.companyId, step, prior);
  const delegates = await delegatesOf(tx, request.companyId, request.module, remaining);
  const skip = new Set([...excluded, ...prior].filter(Boolean));
  let recipients = [...remaining, ...delegates.map((d) => d.toUserId)].filter((id) => !skip.has(id));
  // Nobody left who may decide this level: the administrators stand in.
  if (!remaining.length) recipients = await fallbackAdmins(tx, request, step, prior);
  await notifyUsers(tx, recipients, {
    type: "APPROVAL",
    title: clip(`Approval needed: ${request.title}`),
    body: `${approvalModuleLabel(request.module)} · level ${step.level}`,
    link: approvalLink(request.id),
  });
}

function dueFrom(step: ResolvedStep | undefined, from = new Date()): Date | null {
  return step?.slaHours ? new Date(from.getTime() + step.slaHours * 3600_000) : null;
}

export interface StartApprovalInput {
  companyId: string;
  module: string;
  entityType: string;
  entityId: string;
  /** Shown to approvers and in notifications: keep salary amounts out of it. */
  title: string;
  requesterUserId: string;
  subjectEmployeeId?: string | null;
  amount?: number | null;
  days?: number | null;
  /** Default: the subject's (or else the requester's) plant. */
  locationId?: string | null;
  /** Default: the subject's (or else the requester's) department. */
  departmentId?: string | null;
  /**
   * Other parties to the record who must not decide it (removed from every
   * step, like the requester). The module's handler can add more through
   * `partiesOf` (e.g. the colleague in a shift swap).
   */
  excludeUserIds?: string[] | null;
}

/**
 * Open an approval for a business record, inside the caller's transaction.
 * Always returns PENDING (the APPROVED member of the type is reserved; the
 * engine never auto-approves). Throws 409 when the record already has a
 * pending approval or nobody could decide it.
 */
export async function startApproval(tx: Tx, input: StartApprovalInput): Promise<{ id: string; status: "PENDING" | "APPROVED" }> {
  const moduleKey = input.module.trim();
  const title = input.title.trim();
  if (!moduleKey || !input.entityType || !input.entityId) throw new ApiError(400, "Approval module and record are required");
  if (!title) throw new ApiError(400, "Approval title is required");
  for (const [label, value] of [["Amount", input.amount], ["Days", input.days]] as const) {
    if (value != null && (!Number.isFinite(value) || value < 0)) throw new ApiError(400, `${label} must be a positive number`);
  }

  const requester = await tx.user.findFirst({ where: { id: input.requesterUserId, companyId: input.companyId }, select: { id: true, employee: { select: { id: true, companyId: true, locationId: true, departmentId: true } } } });
  if (!requester) throw new ApiError(404, "Requester not found");
  const requesterEmployee = requester.employee?.companyId === input.companyId ? requester.employee : null;
  const subject = input.subjectEmployeeId
    ? await tx.employee.findFirst({ where: { id: input.subjectEmployeeId, companyId: input.companyId }, select: { id: true, userId: true, locationId: true, departmentId: true } })
    : null;
  if (input.subjectEmployeeId && !subject) throw new ApiError(404, "Employee not found");
  const lineEmployee = subject ?? requesterEmployee;

  const existing = await tx.approvalRequest.findFirst({ where: { companyId: input.companyId, entityType: input.entityType, entityId: input.entityId, status: "PENDING" }, select: { id: true } });
  if (existing) throw new ApiError(409, "This record already has an approval in progress");

  const facts: RequestFacts = {
    amount: input.amount ?? null,
    days: input.days ?? null,
    locationId: input.locationId !== undefined ? input.locationId : lineEmployee?.locationId ?? null,
    departmentId: input.departmentId !== undefined ? input.departmentId : lineEmployee?.departmentId ?? null,
  };
  const policies = await tx.approvalPolicy.findMany({
    where: { companyId: input.companyId, module: moduleKey, isActive: true },
    include: { steps: { orderBy: { level: "asc" } } },
    orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
  });
  const policy = pickPolicy(policies, facts);
  const policySteps: PolicyStepInput[] = policy?.steps.length ? policy.steps : DEFAULT_APPROVAL_STEPS;
  const handlerParties = (await getApprovalHandler(moduleKey)?.partiesOf?.(tx, { companyId: input.companyId, entityType: input.entityType, entityId: input.entityId })) ?? [];
  const parties = [...new Set([...(input.excludeUserIds ?? []), ...handlerParties].filter((id): id is string => !!id))];

  const steps = await resolveChain(tx, {
    companyId: input.companyId,
    requesterUserId: requester.id,
    lineEmployeeId: lineEmployee?.id ?? null,
    subjectUserId: subject?.userId ?? null,
    excludedUserIds: parties,
    locationId: facts.locationId,
    departmentId: facts.departmentId,
  }, policySteps);
  const level = firstActiveLevel(steps)!;
  const step = stepAt(steps, level)!;

  let request: ApprovalRequest;
  try {
    request = await tx.approvalRequest.create({
      data: {
        companyId: input.companyId, module: moduleKey, entityType: input.entityType, entityId: input.entityId,
        title: clip(title, 200), requesterUserId: requester.id, subjectEmployeeId: subject?.id ?? null,
        policyId: policy?.steps.length ? policy.id : null,
        stepsJson: steps as unknown as Prisma.InputJsonArray,
        currentLevel: level, amount: input.amount ?? null, days: input.days ?? null, locationId: facts.locationId,
        dueAt: dueFrom(step),
      },
    });
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") throw new ApiError(409, "This record already has an approval in progress");
    throw error;
  }

  await notifyLevel(tx, request, step, [requester.id]);
  await writeAudit({
    companyId: input.companyId, userId: requester.id, action: "APPROVAL_SUBMITTED", entity: "ApprovalRequest", entityId: request.id,
    meta: { module: moduleKey, entityType: input.entityType, entityId: input.entityId, policyId: request.policyId, levels: steps.filter((s) => !s.skipped).length, fallback: steps.some((s) => s.fallback) },
  }, tx);
  return { id: request.id, status: "PENDING" };
}

async function lockRequest(tx: Tx, requestId: string, companyId: string): Promise<ApprovalRequest> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM ApprovalRequest WHERE id = ${requestId} AND companyId = ${companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Approval request not found");
  return tx.approvalRequest.findUniqueOrThrow({ where: { id: requestId } });
}

export type ApproverCapacity = { allowed: true; onBehalfOf: string | null; fallback?: "ADMIN" } | { allowed: false; reason: string };

/**
 * Whether the session may decide the request's current level: directly, or
 * through an active delegation (today, all modules or this one) from one of
 * the level's approvers who is still active.
 *
 * Nobody decides two levels of one request: whoever approved an earlier level
 * (directly or on someone's behalf) is refused, and so is a delegation from
 * them. Parties to the record (step.excludedUserIds) are refused too.
 *
 * Stuck level: when none of the level's approvers can still decide it (they
 * exited or were deactivated, or only earlier approvers are left), an active
 * ADMIN who is not the requester, the subject, a party or an earlier approver
 * may decide it (`fallback: "ADMIN"`, audited).
 */
export async function approverCapacity(
  client: Pick<Tx, "approvalDelegation" | "user" | "company" | "approvalAction" | "employee">,
  request: Pick<ApprovalRequest, "id" | "companyId" | "module" | "status" | "currentLevel" | "stepsJson" | "requesterUserId" | "subjectEmployeeId">,
  session: ApprovalSession,
): Promise<ApproverCapacity> {
  if (request.companyId !== session.companyId) return { allowed: false, reason: "Approval request not found" };
  if (request.status !== "PENDING") return { allowed: false, reason: "This request was already decided" };
  if (request.requesterUserId === session.sub) return { allowed: false, reason: "You cannot decide your own request" };
  if (request.subjectEmployeeId && session.employeeId === request.subjectEmployeeId) return { allowed: false, reason: "You cannot decide a request about yourself" };
  const step = stepAt(readSteps(request.stepsJson), request.currentLevel);
  if (!step) return { allowed: false, reason: "This approval has no approver at its current level; an administrator should cancel it" };
  if (step.excludedUserIds?.includes(session.sub)) return { allowed: false, reason: "You cannot approve a request you are a party to" };
  const prior = await priorApprovers(client, request);
  if (prior.has(session.sub)) return { allowed: false, reason: "You already approved an earlier level of this request; another approver must decide this level" };
  if (step.userIds.includes(session.sub)) return { allowed: true, onBehalfOf: null };
  const candidates = step.userIds.filter((id) => id !== request.requesterUserId && !prior.has(id) && !step.excludedUserIds?.includes(id));
  const delegations = (await delegatesOf(client, request.companyId, request.module, candidates)).filter((d) => d.toUserId === session.sub);
  if (delegations.length) {
    const activeFrom = await client.user.findMany({ where: { companyId: request.companyId, isActive: true, id: { in: delegations.map((d) => d.fromUserId) } }, select: { id: true } });
    const from = delegations.find((d) => activeFrom.some((u) => u.id === d.fromUserId));
    if (from) return { allowed: true, onBehalfOf: from.fromUserId };
  }
  if (session.role === "ADMIN" && !(await remainingApprovers(client, request.companyId, step, prior)).length) {
    if ((await fallbackAdmins(client, request, step, prior)).includes(session.sub)) return { allowed: true, onBehalfOf: null, fallback: "ADMIN" };
  }
  return { allowed: false, reason: "You are not an approver for this step" };
}

export interface DecideApprovalInput {
  requestId: string;
  session: ApprovalSession;
  decision: "APPROVE" | "REJECT";
  comment?: string | null;
}

/**
 * Record one approver's decision on the current level. Approving the last
 * level (or any rejection) finishes the request and runs the module's
 * handler in this transaction. The row is locked first, so two approvers
 * deciding at once cannot both win.
 */
export async function decideApproval(tx: Tx, input: DecideApprovalInput): Promise<{ id: string; status: ApprovalRequest["status"]; currentLevel: number }> {
  const { session } = input;
  const comment = input.comment?.trim() || null;
  if (input.decision === "REJECT" && !comment) throw new ApiError(400, "Add a comment explaining the rejection");
  if (comment && comment.length > 1000) throw new ApiError(400, "Comment must be 1000 characters or fewer");

  const request = await lockRequest(tx, input.requestId, session.companyId);
  if (request.status !== "PENDING") throw new ApiError(409, "This request was already decided");
  const capacity = await approverCapacity(tx, request, session);
  if (!capacity.allowed) throw new ApiError(403, capacity.reason);

  const steps = readSteps(request.stepsJson);
  const nextLevel = input.decision === "APPROVE" ? nextActiveLevel(steps, request.currentLevel) : null;
  const finishing = nextLevel == null;
  const handler = getApprovalHandler(request.module);
  if (finishing && !handler) throw new ApiError(409, `${approvalModuleLabel(request.module)} approvals are not connected yet; the decision was not saved`);

  const decision = input.decision === "APPROVE" ? "APPROVED" : "REJECTED";
  await tx.approvalAction.create({ data: { requestId: request.id, level: request.currentLevel, actorUserId: session.sub, onBehalfOf: capacity.onBehalfOf, decision, comment } });

  const now = new Date();
  const claimed = await tx.approvalRequest.updateMany({
    where: { id: request.id, status: "PENDING", currentLevel: request.currentLevel },
    data: finishing
      ? { status: decision, decidedAt: now, dueAt: null }
      // A new level starts a new SLA: its reminder / escalation have not been sent (src/lib/jobs/approval-sla.ts).
      : { currentLevel: nextLevel!, dueAt: dueFrom(stepAt(steps, nextLevel!), now), remindedAt: null, escalatedAt: null },
  });
  if (claimed.count !== 1) throw new ApiError(409, "This request changed while you were deciding; reload and try again");
  const updated = await tx.approvalRequest.findUniqueOrThrow({ where: { id: request.id } });

  if (finishing) {
    if (decision === "APPROVED") await handler!.onApproved(tx, updated);
    else await handler!.onRejected?.(tx, updated);
    if (request.requesterUserId) {
      await notifyUsers(tx, [request.requesterUserId], {
        type: "APPROVAL",
        title: clip(`${decision === "APPROVED" ? "Approved" : "Rejected"}: ${request.title}`),
        body: decision === "REJECTED" && comment ? clip(comment, 200) : approvalModuleLabel(request.module),
        link: approvalLink(request.id),
      });
    }
  } else {
    await notifyLevel(tx, updated, stepAt(steps, nextLevel!)!, [request.requesterUserId]);
  }

  await writeAudit({
    companyId: session.companyId, userId: session.sub,
    action: finishing ? `APPROVAL_${decision}` : "APPROVAL_STEP_APPROVED",
    entity: "ApprovalRequest", entityId: request.id,
    meta: { module: request.module, entityType: request.entityType, entityId: request.entityId, level: request.currentLevel, onBehalfOf: capacity.onBehalfOf, nextLevel, ...(capacity.fallback ? { fallback: capacity.fallback } : {}) },
  }, tx);
  return { id: updated.id, status: updated.status, currentLevel: updated.currentLevel };
}

/**
 * Withdraw a pending request: its requester, or an ADMIN. A reason is
 * required. An administrator cannot cancel a request about themself that
 * someone else raised (it would let them overrule a decision on their own
 * record).
 */
export async function cancelApproval(tx: Tx, input: { requestId: string; session: ApprovalSession; reason: string }): Promise<{ id: string; status: ApprovalRequest["status"] }> {
  const { session } = input;
  const reason = input.reason?.trim();
  if (!reason) throw new ApiError(400, "Give a reason for cancelling");
  if (reason.length > 1000) throw new ApiError(400, "Reason must be 1000 characters or fewer");
  const request = await lockRequest(tx, input.requestId, session.companyId);
  if (request.requesterUserId !== session.sub && session.role !== "ADMIN") throw new ApiError(403, "Only the requester or an administrator can cancel this request");
  if (request.requesterUserId !== session.sub && request.subjectEmployeeId && session.employeeId === request.subjectEmployeeId) {
    throw new ApiError(403, "You cannot cancel a request about yourself; another administrator must do it");
  }
  if (request.status !== "PENDING") throw new ApiError(409, "Only a pending request can be cancelled");

  await tx.approvalAction.create({ data: { requestId: request.id, level: request.currentLevel, actorUserId: session.sub, decision: "CANCELLED", comment: reason } });
  const now = new Date();
  const claimed = await tx.approvalRequest.updateMany({ where: { id: request.id, status: "PENDING" }, data: { status: "CANCELLED", decidedAt: now, dueAt: null } });
  if (claimed.count !== 1) throw new ApiError(409, "This request changed while you were cancelling; reload and try again");
  const updated = await tx.approvalRequest.findUniqueOrThrow({ where: { id: request.id } });
  await getApprovalHandler(request.module)?.onCancelled?.(tx, updated);

  const step = stepAt(readSteps(request.stepsJson), request.currentLevel);
  const recipients = [...(step?.userIds ?? []), ...(request.requesterUserId && request.requesterUserId !== session.sub ? [request.requesterUserId] : [])].filter((id) => id !== session.sub);
  await notifyUsers(tx, recipients, { type: "APPROVAL", title: clip(`Cancelled: ${request.title}`), body: clip(reason, 200), link: approvalLink(request.id) });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPROVAL_CANCELLED", entity: "ApprovalRequest", entityId: request.id, meta: { module: request.module, entityType: request.entityType, entityId: request.entityId, reason } }, tx);
  return { id: updated.id, status: updated.status };
}

/**
 * Close a pending request as CANCELLED without a person's permission checks:
 * for the system (a scheduled job) or a cleanup that already holds the right
 * (an employee's exit). Runs the module's onCancelled handler like a normal
 * cancellation; refuses (409) a module without a handler, so the record and
 * its approval cannot disagree. Returns null when the request is no longer
 * pending. `actorUserId` is recorded on the action ("SYSTEM" for jobs).
 */
export async function systemCancelApproval(tx: Tx, input: { requestId: string; companyId: string; actorUserId: string | null; reason: string; action?: string }): Promise<ApprovalRequest | null> {
  const reason = input.reason.trim().slice(0, 1000) || "Cancelled";
  const request = await lockRequest(tx, input.requestId, input.companyId);
  if (request.status !== "PENDING") return null;
  const handler = getApprovalHandler(request.module);
  if (!handler) throw new ApiError(409, `${approvalModuleLabel(request.module)} approvals are not connected; the request was not cancelled`);
  const actor = input.actorUserId ?? "SYSTEM";
  await tx.approvalAction.create({ data: { requestId: request.id, level: request.currentLevel, actorUserId: actor, decision: "CANCELLED", comment: reason } });
  const claimed = await tx.approvalRequest.updateMany({ where: { id: request.id, status: "PENDING" }, data: { status: "CANCELLED", decidedAt: new Date(), dueAt: null } });
  if (claimed.count !== 1) throw new ApiError(409, "This request changed while it was being cancelled; try again");
  const updated = await tx.approvalRequest.findUniqueOrThrow({ where: { id: request.id } });
  await handler.onCancelled?.(tx, updated);
  const step = stepAt(readSteps(request.stepsJson), request.currentLevel);
  const recipients = [...(step?.userIds ?? []), ...(request.requesterUserId ? [request.requesterUserId] : [])].filter((id) => id !== input.actorUserId);
  await notifyUsers(tx, recipients, { type: "APPROVAL", title: clip(`Cancelled: ${request.title}`), body: clip(reason, 200), link: approvalLink(request.id) });
  await writeAudit({
    companyId: input.companyId, userId: input.actorUserId ?? undefined, action: input.action ?? "APPROVAL_CANCELLED", entity: "ApprovalRequest", entityId: request.id,
    meta: { module: request.module, entityType: request.entityType, entityId: request.entityId, reason, system: true },
  }, tx);
  return updated;
}

export type PendingApproval = ApprovalRequest & { onBehalfOf: string | null; currentStep: ResolvedStep | null; fallback?: "ADMIN" };

/**
 * Pending requests the session can decide now: its own current-level ones
 * plus those of users who delegated to it today, and for an ADMIN the stuck
 * ones (no current-level approver can still decide). Requests whose earlier
 * level the session approved, or that it is a party to, are left out (see
 * approverCapacity). Oldest first.
 */
export async function pendingApprovalsFor(session: ApprovalSession, client: Client = db): Promise<PendingApproval[]> {
  const today = await companyToday(client, session.companyId);
  const canReceive = (DELEGATE_ROLES as readonly string[]).includes(session.role);
  const delegations = canReceive ? await client.approvalDelegation.findMany({
    where: { companyId: session.companyId, toUserId: session.sub, startsOn: { lte: today }, endsOn: { gte: today } },
    select: { fromUserId: true, module: true },
  }) : [];
  const activeFrom = delegations.length
    ? new Set((await client.user.findMany({ where: { companyId: session.companyId, isActive: true, id: { in: delegations.map((d) => d.fromUserId) } }, select: { id: true } })).map((u) => u.id))
    : new Set<string>();
  const usable = delegations.filter((d) => activeFrom.has(d.fromUserId));
  const ids = [...new Set([session.sub, ...usable.map((d) => d.fromUserId)])];

  // Steps are expanded with JSON_TABLE; user ids compare byte-exact (utf8mb4_bin), as in the JSON.
  const rows = await client.$queryRaw<{ id: string; createdAt: Date }[]>`
    SELECT DISTINCT r.id, r.createdAt FROM ApprovalRequest r,
      JSON_TABLE(r.stepsJson, '$[*]' COLUMNS (
        lvl INT PATH '$.level',
        NESTED PATH '$.userIds[*]' COLUMNS (uid VARCHAR(191) COLLATE utf8mb4_bin PATH '$'))) s
    WHERE r.companyId = ${session.companyId} AND r.status = 'PENDING'
      AND s.lvl = r.currentLevel AND s.uid IN (${Prisma.join(ids)})
    ORDER BY r.createdAt ASC
    LIMIT 500`;
  // Stuck levels: no listed approver is still active and free to decide (not an earlier approver of the request).
  const stuck = session.role === "ADMIN" ? await client.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM ApprovalRequest r
    WHERE r.companyId = ${session.companyId} AND r.status = 'PENDING'
      AND EXISTS (
        SELECT 1 FROM JSON_TABLE(r.stepsJson, '$[*]' COLUMNS (lvl INT PATH '$.level', skipped VARCHAR(10) PATH '$.skipped')) s
        WHERE s.lvl = r.currentLevel AND COALESCE(s.skipped, 'false') <> 'true'
      )
      AND NOT EXISTS (
        SELECT 1 FROM JSON_TABLE(r.stepsJson, '$[*]' COLUMNS (
            lvl INT PATH '$.level', skipped VARCHAR(10) PATH '$.skipped', excluded JSON PATH '$.excludedUserIds',
            NESTED PATH '$.userIds[*]' COLUMNS (uid VARCHAR(191) COLLATE utf8mb4_bin PATH '$'))) s
        JOIN \`User\` usr ON usr.id = s.uid AND usr.companyId = r.companyId AND usr.isActive = TRUE AND usr.role <> 'CONTRACTOR'
        WHERE s.lvl = r.currentLevel AND COALESCE(s.skipped, 'false') <> 'true'
          AND NOT COALESCE(JSON_CONTAINS(s.excluded, JSON_QUOTE(s.uid)), FALSE)
          AND NOT EXISTS (
            SELECT 1 FROM ApprovalAction a
            WHERE a.requestId = r.id AND a.decision = 'APPROVED' AND a.level < r.currentLevel AND (a.actorUserId = s.uid OR a.onBehalfOf = s.uid)
          )
      )
    ORDER BY r.createdAt ASC
    LIMIT 500` : [];
  const stuckIds = new Set(stuck.map((r) => r.id));
  const allIds = [...new Set([...rows.map((r) => r.id), ...stuckIds])];
  if (!allIds.length) return [];
  const requests = await client.approvalRequest.findMany({ where: { id: { in: allIds }, companyId: session.companyId, status: "PENDING" }, orderBy: { createdAt: "asc" } });
  const actions = await client.approvalAction.findMany({ where: { requestId: { in: requests.map((r) => r.id) }, decision: "APPROVED" }, select: { requestId: true, level: true, actorUserId: true, onBehalfOf: true } });
  const subjectIds = [...new Set(requests.map((r) => r.subjectEmployeeId).filter((id): id is string => !!id))];
  const subjectUsers = new Map(subjectIds.length
    ? (await client.employee.findMany({ where: { id: { in: subjectIds }, companyId: session.companyId }, select: { id: true, userId: true } })).map((e) => [e.id, e.userId])
    : []);

  const result: PendingApproval[] = [];
  for (const request of requests) {
    if (request.requesterUserId === session.sub) continue;
    if (request.subjectEmployeeId && request.subjectEmployeeId === session.employeeId) continue;
    const step = stepAt(readSteps(request.stepsJson), request.currentLevel) ?? null;
    if (!step) continue;
    if (step.excludedUserIds?.includes(session.sub)) continue;
    const prior = new Set(actions.filter((a) => a.requestId === request.id && a.level < request.currentLevel).flatMap((a) => [a.actorUserId, a.onBehalfOf].filter((id): id is string => !!id)));
    if (prior.has(session.sub)) continue;
    if (step.userIds.includes(session.sub)) {
      result.push({ ...request, onBehalfOf: null, currentStep: step });
      continue;
    }
    const via = usable.find((d) => step.userIds.includes(d.fromUserId) && d.fromUserId !== request.requesterUserId && !prior.has(d.fromUserId)
      && !step.excludedUserIds?.includes(d.fromUserId) && (d.module == null || d.module === request.module));
    if (via) {
      result.push({ ...request, onBehalfOf: via.fromUserId, currentStep: step });
      continue;
    }
    if (stuckIds.has(request.id) && subjectUsers.get(request.subjectEmployeeId ?? "") !== session.sub) {
      result.push({ ...request, onBehalfOf: null, currentStep: step, fallback: "ADMIN" });
    }
  }
  return result;
}

/** Every approval ever opened for a record, newest first, with its actions. */
export async function approvalHistory(companyId: string, entityType: string, entityId: string, client: Client = db) {
  return client.approvalRequest.findMany({
    where: { companyId, entityType, entityId },
    include: { actions: { orderBy: { createdAt: "asc" } } },
    orderBy: { createdAt: "desc" },
  });
}

/** Display names for user ids of one company: employee name, else email. */
export async function approvalPeople(companyId: string, userIds: (string | null | undefined)[], client: Client = db): Promise<Record<string, { name: string; role: Role }>> {
  const ids = [...new Set(userIds.filter((id): id is string => !!id))];
  if (!ids.length) return {};
  const users = await client.user.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, email: true, role: true, employee: { select: { firstName: true, lastName: true } } } });
  return Object.fromEntries(users.map((user) => [user.id, { name: [user.employee?.firstName, user.employee?.lastName].filter(Boolean).join(" ").trim() || user.email, role: user.role }]));
}
