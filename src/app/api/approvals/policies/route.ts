import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { assertCompanyWide } from "@/lib/plant-scope";
import {
  APPROVAL_MODULE_LIST, APPROVER_ROLES, APPROVER_TYPE_LABELS, DEFAULT_APPROVAL_STEPS, POLICY_MODULE_LIST, isPolicyModule, validatePolicyConditions, validatePolicySteps,
} from "@/lib/approvals";

/** approvals.policies.manage (administrators by default); policies are company-wide. */
async function policyManager() {
  const session = await requireAuth();
  await requirePermission(session, "approvals.policies.manage", "COMPANY");
  await assertCompanyWide(session, "approval policies");
  return session;
}

const stepSchema = z.object({
  level: z.number().int().min(1).max(10),
  approverType: z.enum(["REPORTING_MANAGER", "SKIP_LEVEL_MANAGER", "DEPARTMENT_HEAD", "PLANT_HEAD", "ROLE", "USER"]),
  role: z.enum(APPROVER_ROLES).nullish(),
  userId: z.string().min(1).nullish(),
  slaHours: z.number().int().min(1).max(2160).nullish(),
});
const money = z.number().nonnegative().max(999_999_999_999).nullish();
const dayCount = z.number().nonnegative().max(99_999).nullish();
const fields = {
  // Modules nothing submits yet (UNCONNECTED_MODULES) cannot get a policy.
  module: z.string().refine(isPolicyModule, "Choose a module from the list"),
  name: z.string().trim().min(2).max(120),
  priority: z.number().int().min(0).max(10_000),
  minAmount: money, maxAmount: money, minDays: dayCount, maxDays: dayCount,
  locationId: z.string().min(1).nullish(), departmentId: z.string().min(1).nullish(),
  isActive: z.boolean(),
  steps: z.array(stepSchema).min(1, "Add at least one approval step").max(10),
};
const createSchema = z.object({ ...fields, priority: fields.priority.default(100), isActive: fields.isActive.default(true) });
const patchSchema = z.object({ id: z.string().min(1), ...fields }).partial().required({ id: true });

type StepInput = z.infer<typeof stepSchema>;

/** Keep only the field each approver type uses, then check shape and same-company references. */
async function checkSteps(companyId: string, steps: StepInput[]) {
  const clean = steps.map((step) => ({
    level: step.level, approverType: step.approverType,
    role: step.approverType === "ROLE" ? step.role ?? null : null,
    userId: step.approverType === "USER" ? step.userId ?? null : null,
    slaHours: step.slaHours ?? null,
  }));
  const problem = validatePolicySteps(clean);
  if (problem) throw new ApiError(400, problem);
  const userIds = [...new Set(clean.map((s) => s.userId).filter((id): id is string => !!id))];
  if (userIds.length) {
    const found = await db.user.count({ where: { id: { in: userIds }, companyId, isActive: true, role: { not: "CONTRACTOR" } } });
    if (found !== userIds.length) throw new ApiError(400, "A chosen approver is not an active user of this company");
  }
  return clean.sort((a, b) => a.level - b.level);
}

async function checkScope(companyId: string, data: { locationId?: string | null; departmentId?: string | null }) {
  if (data.locationId && !(await db.location.count({ where: { id: data.locationId, companyId } }))) throw new ApiError(400, "Plant not found");
  if (data.departmentId && !(await db.department.count({ where: { id: data.departmentId, companyId } }))) throw new ApiError(400, "Department not found");
}

const include = { steps: { orderBy: { level: "asc" as const } }, _count: { select: { requests: { where: { status: "PENDING" as const } } } } };

export const GET = handle(async () => {
  const session = await policyManager();
  const companyId = session.companyId;
  const [policies, users, departments, locations] = await Promise.all([
    db.approvalPolicy.findMany({ where: { companyId }, include, orderBy: [{ module: "asc" }, { priority: "asc" }, { createdAt: "asc" }] }),
    db.user.findMany({ where: { companyId, isActive: true, role: { not: "CONTRACTOR" } }, select: { id: true, email: true, role: true, employee: { select: { firstName: true, lastName: true } } }, orderBy: { email: "asc" } }),
    db.department.findMany({ where: { companyId }, select: { id: true, name: true, code: true }, orderBy: { name: "asc" } }),
    db.location.findMany({ where: { companyId }, select: { id: true, name: true, code: true }, orderBy: { name: "asc" } }),
  ]);
  return Response.json({
    policies: policies.map(({ _count, ...policy }) => ({ ...policy, pendingCount: _count.requests })),
    // Connected modules, plus any other module that already has a policy (so it can still be reviewed or switched off).
    modules: APPROVAL_MODULE_LIST.filter((m) => POLICY_MODULE_LIST.some((p) => p.value === m.value) || policies.some((p) => p.module === m.value)),
    approverTypes: Object.entries(APPROVER_TYPE_LABELS).map(([value, label]) => ({ value, label })),
    roles: APPROVER_ROLES,
    defaultSteps: DEFAULT_APPROVAL_STEPS,
    users: users.map((u) => ({ id: u.id, role: u.role, name: [u.employee?.firstName, u.employee?.lastName].filter(Boolean).join(" ").trim() || u.email })),
    departments, locations,
  });
});

export const POST = handle(async (req) => {
  const session = await policyManager();
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid approval policy"));
  const { steps: rawSteps, ...data } = parsed.data;
  const conditionProblem = validatePolicyConditions(data);
  if (conditionProblem) return jsonError(conditionProblem);
  await checkScope(session.companyId, data);
  const steps = await checkSteps(session.companyId, rawSteps);
  const policy = await db.$transaction(async (tx) => {
    const created = await tx.approvalPolicy.create({
      data: {
        companyId: session.companyId, module: data.module, name: data.name, priority: data.priority,
        minAmount: data.minAmount ?? null, maxAmount: data.maxAmount ?? null, minDays: data.minDays ?? null, maxDays: data.maxDays ?? null,
        locationId: data.locationId ?? null, departmentId: data.departmentId ?? null, isActive: data.isActive, createdById: session.sub,
        steps: { create: steps },
      },
      include,
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPROVAL_POLICY_CREATED", entity: "ApprovalPolicy", entityId: created.id, meta: { module: data.module, name: data.name, levels: steps.length } }, tx);
    return created;
  });
  return Response.json({ policy }, { status: 201 });
});

/** Edit a policy. Requests already submitted keep the chain they were resolved with. */
export const PATCH = handle(async (req) => {
  const session = await policyManager();
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid approval policy"));
  const { id, steps: rawSteps, ...changes } = parsed.data;
  const current = await db.approvalPolicy.findFirst({ where: { id, companyId: session.companyId } });
  if (!current) return jsonError("Approval policy not found", 404);
  const merged = {
    minAmount: changes.minAmount !== undefined ? changes.minAmount : current.minAmount,
    maxAmount: changes.maxAmount !== undefined ? changes.maxAmount : current.maxAmount,
    minDays: changes.minDays !== undefined ? changes.minDays : current.minDays,
    maxDays: changes.maxDays !== undefined ? changes.maxDays : current.maxDays,
  };
  const conditionProblem = validatePolicyConditions(merged);
  if (conditionProblem) return jsonError(conditionProblem);
  await checkScope(session.companyId, changes);
  const steps = rawSteps ? await checkSteps(session.companyId, rawSteps) : null;

  const data: Prisma.ApprovalPolicyUpdateInput = {};
  if (changes.module !== undefined) data.module = changes.module;
  if (changes.name !== undefined) data.name = changes.name;
  if (changes.priority !== undefined) data.priority = changes.priority;
  if (changes.isActive !== undefined) data.isActive = changes.isActive;
  for (const key of ["minAmount", "maxAmount", "minDays", "maxDays", "locationId", "departmentId"] as const) {
    if (changes[key] !== undefined) (data as Record<string, unknown>)[key] = changes[key] ?? null;
  }
  const policy = await db.$transaction(async (tx) => {
    if (steps) {
      await tx.approvalPolicyStep.deleteMany({ where: { policyId: id } });
      await tx.approvalPolicyStep.createMany({ data: steps.map((step) => ({ ...step, policyId: id })) });
    }
    const updated = await tx.approvalPolicy.update({ where: { id }, data, include });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPROVAL_POLICY_UPDATED", entity: "ApprovalPolicy", entityId: id, meta: { fields: Object.keys(data), stepsReplaced: !!steps } }, tx);
    return updated;
  });
  const { _count, ...rest } = policy;
  return Response.json({ policy: { ...rest, pendingCount: _count.requests } });
});

/** Delete a policy that no pending request uses; otherwise deactivate it instead. */
export const DELETE = handle(async (req) => {
  const session = await policyManager();
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return jsonError("Policy id is required");
  const policy = await db.approvalPolicy.findFirst({ where: { id, companyId: session.companyId }, select: { id: true, name: true, module: true } });
  if (!policy) return jsonError("Approval policy not found", 404);
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "ApprovalPolicy" WHERE id = ${id} FOR UPDATE`;
    const pending = await tx.approvalRequest.count({ where: { policyId: id, status: "PENDING" } });
    if (pending) throw new ApiError(409, `${pending} pending request${pending === 1 ? " uses" : "s use"} this policy; deactivate it instead`);
    await tx.approvalPolicy.delete({ where: { id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPROVAL_POLICY_DELETED", entity: "ApprovalPolicy", entityId: id, meta: { name: policy.name, module: policy.module } }, tx);
  });
  return Response.json({ ok: true });
});
