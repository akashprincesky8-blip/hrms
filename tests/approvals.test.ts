import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import {
  APPROVAL_MODULES, firstActiveLevel, isApprovalModule, nextActiveLevel, pickPolicy, policyMatches, resolveChain,
  validatePolicyConditions, validatePolicySteps, type PolicyStepInput, type ResolvedStep,
} from "../src/lib/approvals";
import { getApprovalHandler, registerApprovalHandler, unregisterApprovalHandler } from "../src/lib/approval-handlers";

type User = { id: string; companyId: string; role: string; isActive: boolean };
type Emp = { id: string; companyId: string; userId: string | null; managerId: string | null };

/** In-memory stand-in for the four tables chain resolution reads. */
function fakeClient(data: { users: User[]; employees: Emp[]; departments?: { id: string; companyId: string; headEmployeeId: string | null }[]; locations?: { id: string; companyId: string; headEmployeeId: string | null }[] }) {
  const emp = (id: string | null | undefined) => data.employees.find((e) => e.id === id);
  const userMatches = (u: User, where: Record<string, unknown>) => {
    if (where.companyId && u.companyId !== where.companyId) return false;
    if (where.isActive !== undefined && u.isActive !== where.isActive) return false;
    const role = where.role as undefined | string | { in?: string[]; not?: string };
    if (typeof role === "string" && u.role !== role) return false;
    if (role && typeof role === "object" && role.in && !role.in.includes(u.role)) return false;
    if (role && typeof role === "object" && role.not && u.role === role.not) return false;
    const id = where.id as undefined | { in?: string[]; notIn?: string[] };
    if (id?.in && !id.in.includes(u.id)) return false;
    if (id?.notIn && id.notIn.includes(u.id)) return false;
    return true;
  };
  return {
    user: { findMany: async ({ where }: { where: Record<string, unknown> }) => data.users.filter((u) => userMatches(u, where)).map((u) => ({ id: u.id })) },
    employee: {
      findFirst: async ({ where }: { where: { id: string; companyId: string } }) => {
        const e = emp(where.id);
        if (!e || e.companyId !== where.companyId) return null;
        const m = emp(e.managerId);
        const mm = emp(m?.managerId);
        return { userId: e.userId, managerId: e.managerId, manager: m ? { userId: m.userId, companyId: m.companyId, managerId: m.managerId, manager: mm ? { userId: mm.userId, companyId: mm.companyId } : null } : null };
      },
    },
    department: { findFirst: async ({ where }: { where: { id: string; companyId: string } }) => data.departments?.find((d) => d.id === where.id && d.companyId === where.companyId) ?? null },
    location: { findFirst: async ({ where }: { where: { id: string; companyId: string } }) => data.locations?.find((l) => l.id === where.id && l.companyId === where.companyId) ?? null },
  } as never;
}

const users: User[] = [
  { id: "u-emp", companyId: "c", role: "EMPLOYEE", isActive: true },
  { id: "u-mgr", companyId: "c", role: "MANAGER", isActive: true },
  { id: "u-skip", companyId: "c", role: "MANAGER", isActive: true },
  { id: "u-hr", companyId: "c", role: "HR", isActive: true },
  { id: "u-hr-off", companyId: "c", role: "HR", isActive: false },
  { id: "u-admin", companyId: "c", role: "ADMIN", isActive: true },
  { id: "u-head", companyId: "c", role: "EMPLOYEE", isActive: true },
  { id: "u-other-co", companyId: "x", role: "ADMIN", isActive: true },
  { id: "u-contractor", companyId: "c", role: "CONTRACTOR", isActive: true },
];
const employees: Emp[] = [
  { id: "e-emp", companyId: "c", userId: "u-emp", managerId: "e-mgr" },
  { id: "e-mgr", companyId: "c", userId: "u-mgr", managerId: "e-skip" },
  { id: "e-skip", companyId: "c", userId: "u-skip", managerId: null },
  { id: "e-head", companyId: "c", userId: "u-head", managerId: null },
  { id: "e-foreign-mgr", companyId: "x", userId: "u-other-co", managerId: null },
  { id: "e-leaky", companyId: "c", userId: null, managerId: "e-foreign-mgr" },
];
const client = fakeClient({ users, employees, departments: [{ id: "d", companyId: "c", headEmployeeId: "e-head" }], locations: [{ id: "l", companyId: "c", headEmployeeId: "e-head" }] });
const ctx = { companyId: "c", requesterUserId: "u-emp", lineEmployeeId: "e-emp", departmentId: "d", locationId: "l" };
const step = (level: number, approverType: PolicyStepInput["approverType"], extra: Partial<PolicyStepInput> = {}): PolicyStepInput => ({ level, approverType, ...extra });

describe("approval module catalogue", () => {
  it("lists every module the engine serves with a label", () => {
    expect(Object.keys(APPROVAL_MODULES)).toHaveLength(24);
    expect(isApprovalModule("FULL_AND_FINAL")).toBe(true);
    expect(isApprovalModule("TEST")).toBe(false);
    expect(isApprovalModule("toString")).toBe(false);
  });
});

describe("policyMatches", () => {
  it("treats null conditions as any", () => {
    expect(policyMatches({}, {})).toBe(true);
    expect(policyMatches({ minAmount: null, maxAmount: null }, { amount: 5 })).toBe(true);
  });
  it("matches amount and day ranges inclusively and needs the fact when a range is set", () => {
    const policy = { minAmount: "100000", maxAmount: 500000 };
    expect(policyMatches(policy, { amount: 100000 })).toBe(true);
    expect(policyMatches(policy, { amount: 500000 })).toBe(true);
    expect(policyMatches(policy, { amount: 99999 })).toBe(false);
    expect(policyMatches(policy, { amount: 500001 })).toBe(false);
    expect(policyMatches(policy, {})).toBe(false);
    expect(policyMatches({ minDays: 3 }, { days: 2.5 })).toBe(false);
    expect(policyMatches({ minDays: 3 }, { days: 3 })).toBe(true);
  });
  it("matches location and department exactly", () => {
    expect(policyMatches({ locationId: "l" }, { locationId: "l" })).toBe(true);
    expect(policyMatches({ locationId: "l" }, { locationId: "other" })).toBe(false);
    expect(policyMatches({ departmentId: "d" }, {})).toBe(false);
  });
  it("picks the first matching policy in priority order", () => {
    const policies = [{ id: "big", minAmount: 1000 }, { id: "any" }];
    expect(pickPolicy(policies, { amount: 5000 })?.id).toBe("big");
    expect(pickPolicy(policies, { amount: 10 })?.id).toBe("any");
    expect(pickPolicy([{ id: "big", minAmount: 1000 }], { amount: 10 })).toBeNull();
  });
});

describe("policy validation", () => {
  it("requires contiguous levels starting at 1", () => {
    expect(validatePolicySteps([])).toMatch(/at least one/);
    expect(validatePolicySteps([step(1, "REPORTING_MANAGER"), step(3, "ROLE", { role: "HR" })])).toMatch(/without gaps/);
    expect(validatePolicySteps([step(1, "REPORTING_MANAGER"), step(1, "SKIP_LEVEL_MANAGER")])).toMatch(/without gaps/);
    expect(validatePolicySteps([step(2, "REPORTING_MANAGER"), step(1, "ROLE", { role: "HR" })])).toBeNull();
  });
  it("needs a role for ROLE and a user for USER", () => {
    expect(validatePolicySteps([step(1, "ROLE")])).toMatch(/choose a role/);
    expect(validatePolicySteps([step(1, "ROLE", { role: "CONTRACTOR" })])).toMatch(/cannot approve/);
    expect(validatePolicySteps([step(1, "USER")])).toMatch(/choose a user/);
    expect(validatePolicySteps([step(1, "USER", { userId: "u" }), step(2, "ROLE", { role: "ADMIN", slaHours: 0 })])).toMatch(/SLA/);
  });
  it("rejects inverted or negative ranges", () => {
    expect(validatePolicyConditions({ minAmount: 10, maxAmount: 5 })).toMatch(/Minimum amount/);
    expect(validatePolicyConditions({ minDays: -1 })).toMatch(/negative/);
    expect(validatePolicyConditions({ minAmount: 5, maxAmount: 5 })).toBeNull();
  });
});

describe("level navigation", () => {
  const steps: ResolvedStep[] = [
    { level: 1, approverType: "REPORTING_MANAGER", role: null, userId: null, userIds: [], slaHours: null, skipped: true },
    { level: 2, approverType: "ROLE", role: "HR", userId: null, userIds: ["a"], slaHours: 4 },
    { level: 3, approverType: "USER", role: null, userId: "b", userIds: ["b"], slaHours: null },
  ];
  it("skips passed-over levels", () => {
    expect(firstActiveLevel(steps)).toBe(2);
    expect(nextActiveLevel(steps, 2)).toBe(3);
    expect(nextActiveLevel(steps, 3)).toBeNull();
  });
});

describe("resolveChain", () => {
  it("resolves manager, skip-level, department and plant heads, roles and users", async () => {
    const chain = await resolveChain(client, ctx, [
      step(1, "REPORTING_MANAGER"), step(2, "SKIP_LEVEL_MANAGER"), step(3, "DEPARTMENT_HEAD"), step(4, "PLANT_HEAD"),
      step(5, "ROLE", { role: "HR", slaHours: 24 }), step(6, "USER", { userId: "u-admin" }),
    ]);
    expect(chain.map((s) => s.userIds)).toEqual([["u-mgr"], ["u-skip"], ["u-head"], ["u-head"], ["u-hr"], ["u-admin"]]);
    expect(chain[4].slaHours).toBe(24);
    expect(chain.some((s) => s.skipped || s.fallback)).toBe(false);
  });

  it("never includes the requester and skips a step left empty when another remains", async () => {
    const chain = await resolveChain(client, { ...ctx, requesterUserId: "u-mgr" }, [step(1, "REPORTING_MANAGER"), step(2, "ROLE", { role: "HR" })]);
    expect(chain[0]).toMatchObject({ level: 1, skipped: true, userIds: [] });
    expect(chain[1].userIds).toEqual(["u-hr"]);
    expect(firstActiveLevel(chain)).toBe(2);
  });

  it("drops inactive, contractor and other-company users", async () => {
    const chain = await resolveChain(client, ctx, [step(1, "USER", { userId: "u-other-co" }), step(2, "USER", { userId: "u-contractor" }), step(3, "USER", { userId: "u-hr-off" }), step(4, "ROLE", { role: "HR" })]);
    expect(chain.slice(0, 3).every((s) => s.skipped)).toBe(true);
    expect(chain[3].userIds).toEqual(["u-hr"]);
  });

  it("ignores a manager from another company", async () => {
    const chain = await resolveChain(client, { ...ctx, lineEmployeeId: "e-leaky" }, [step(1, "REPORTING_MANAGER"), step(2, "ROLE", { role: "HR" })]);
    expect(chain[0].skipped).toBe(true);
  });

  it("falls back to other active admins when no step resolves", async () => {
    const chain = await resolveChain(client, { ...ctx, lineEmployeeId: "e-skip" }, [step(1, "REPORTING_MANAGER", { slaHours: 8 })]);
    expect(chain).toHaveLength(2);
    expect(chain[1]).toMatchObject({ level: 2, fallback: "ADMIN", userIds: ["u-admin"], slaHours: 8 });
  });

  it("supports the two-role default step and excludes the subject's own login", async () => {
    const chain = await resolveChain(client, { ...ctx, subjectUserId: "u-hr" }, [{ level: 1, approverType: "ROLE", role: null, roles: ["ADMIN", "HR"] }]);
    expect(chain[0].userIds).toEqual(["u-admin"]);
  });

  it("refuses when nobody but the requester could approve", async () => {
    await expect(resolveChain(client, { ...ctx, requesterUserId: "u-admin", lineEmployeeId: "e-skip" }, [step(1, "REPORTING_MANAGER")])).rejects.toMatchObject({ status: 409 });
  });
});

describe("handler registry", () => {
  it("registers, replaces and removes handlers", () => {
    const first = { onApproved: vi.fn() };
    const second = { onApproved: vi.fn() };
    registerApprovalHandler("UNIT_TEST", first);
    registerApprovalHandler("UNIT_TEST", second);
    expect(getApprovalHandler("UNIT_TEST")).toBe(second);
    unregisterApprovalHandler("UNIT_TEST");
    expect(getApprovalHandler("UNIT_TEST")).toBeUndefined();
    expect(() => registerApprovalHandler("X", {} as never)).toThrow(/onApproved/);
  });
});
