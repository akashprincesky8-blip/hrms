import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Permission catalogue defaults and override resolution (no database).
 * The defaults must equal what the existing routes enforce with their role
 * checks today; a change here is a behaviour change and must be deliberate.
 */

const mocks = vi.hoisted(() => ({ findMany: vi.fn(), auditCreate: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: { rolePermission: { findMany: mocks.findMany }, auditLog: { create: mocks.auditCreate } } }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { ApiError } from "../src/lib/errors";
import {
  PERMISSIONS, PERMISSION_KEYS, ROLES, allowedScopes, defaultScope, isLocked, permissionScope, requirePermission, resolveScope, scopeAtLeast,
} from "../src/lib/permissions";
import { allOf, normalizeStateCode } from "../src/lib/plant-scope";

const row = (permission: string) => Object.fromEntries(ROLES.map((role) => [role, defaultScope(role, permission)]));

describe("defaultScope mirrors today's role checks", () => {
  it("matches the current route behaviour for key actions", () => {
    expect(Object.fromEntries([
      "employees.view", "employees.pay.view", "employees.edit", "employees.exit", "attendance.view", "attendance.correct",
      "leave.apply", "leave.approve", "overtime.approve", "attendance.extensions.approve", "payroll.payslips.view",
      "payroll.run", "payroll.approve", "payroll.pay", "settlements.prepare", "settlements.approve", "finance.review", "finance.pay",
      "reports.view", "plants.manage", "plants.access.manage", "users.manage", "settings.manage", "audit.view",
      "contractors.manage", "contractors.portal", "permissions.manage",
    ].map((key) => [key, row(key)]))).toMatchInlineSnapshot(`
      {
        "attendance.correct": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "COMPANY",
          "MANAGER": "NONE",
        },
        "attendance.extensions.approve": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "COMPANY",
          "MANAGER": "TEAM",
        },
        "attendance.view": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "OWN",
          "HR": "COMPANY",
          "MANAGER": "OWN",
        },
        "audit.view": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "NONE",
          "MANAGER": "NONE",
        },
        "contractors.manage": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "COMPANY",
          "MANAGER": "NONE",
        },
        "contractors.portal": {
          "ADMIN": "NONE",
          "CONTRACTOR": "OWN",
          "EMPLOYEE": "NONE",
          "HR": "NONE",
          "MANAGER": "NONE",
        },
        "employees.edit": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "COMPANY",
          "MANAGER": "NONE",
        },
        "employees.exit": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "NONE",
          "MANAGER": "NONE",
        },
        "employees.pay.view": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "COMPANY",
          "MANAGER": "NONE",
        },
        "employees.view": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "OWN",
          "HR": "COMPANY",
          "MANAGER": "TEAM",
        },
        "finance.pay": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "NONE",
          "MANAGER": "NONE",
        },
        "finance.review": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "COMPANY",
          "MANAGER": "NONE",
        },
        "leave.apply": {
          "ADMIN": "OWN",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "OWN",
          "HR": "OWN",
          "MANAGER": "OWN",
        },
        "leave.approve": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "COMPANY",
          "MANAGER": "TEAM",
        },
        "overtime.approve": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "COMPANY",
          "MANAGER": "TEAM",
        },
        "payroll.approve": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "NONE",
          "MANAGER": "NONE",
        },
        "payroll.pay": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "NONE",
          "MANAGER": "NONE",
        },
        "payroll.payslips.view": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "OWN",
          "HR": "COMPANY",
          "MANAGER": "OWN",
        },
        "payroll.run": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "COMPANY",
          "MANAGER": "NONE",
        },
        "permissions.manage": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "NONE",
          "MANAGER": "NONE",
        },
        "plants.access.manage": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "NONE",
          "MANAGER": "NONE",
        },
        "plants.manage": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "COMPANY",
          "MANAGER": "NONE",
        },
        "reports.view": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "COMPANY",
          "MANAGER": "TEAM",
        },
        "settings.manage": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "NONE",
          "MANAGER": "NONE",
        },
        "settlements.approve": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "NONE",
          "MANAGER": "NONE",
        },
        "settlements.prepare": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "COMPANY",
          "MANAGER": "NONE",
        },
        "users.manage": {
          "ADMIN": "COMPANY",
          "CONTRACTOR": "NONE",
          "EMPLOYEE": "NONE",
          "HR": "NONE",
          "MANAGER": "NONE",
        },
      }
    `);
  });

  it("keeps labour providers out of everything but their own portal and self-service", () => {
    for (const key of PERMISSION_KEYS) {
      const scope = defaultScope("CONTRACTOR", key);
      if (key === "contractors.portal") expect(scope).toBe("OWN");
      else expect(scope).toBe("NONE");
      expect(allowedScopes("CONTRACTOR", key).every((s) => s === "NONE" || s === "OWN")).toBe(true);
    }
  });

  it("gives every permission a label, a group and a default inside its allowed scopes", () => {
    for (const key of PERMISSION_KEYS) {
      const def = PERMISSIONS[key];
      expect(key).toMatch(/^[a-z]+(\.[a-z]+)+$/);
      expect(def.label.length).toBeGreaterThan(3);
      expect(def.group.length).toBeGreaterThan(1);
      for (const role of ROLES) expect(def.scopes).toContain(def.defaults[role]);
    }
  });

  it("covers the upcoming modules", () => {
    for (const prefix of ["compliance.rules.", "approvals.", "recruitment.", "performance.", "training.", "assets.", "disciplinary.", "gate.", "canteen."]) {
      expect(PERMISSION_KEYS.some((key) => key.startsWith(prefix))).toBe(true);
    }
    expect(PERMISSION_KEYS).toEqual(expect.arrayContaining(["payroll.hold", "compliance.rules.publish", "approvals.policies.manage"]));
  });

  it("returns NONE for unknown permissions", () => {
    expect(defaultScope("ADMIN", "nope.nothing")).toBe("NONE");
    expect(resolveScope("ADMIN", "nope.nothing", "COMPANY")).toBe("NONE");
  });
});

describe("override resolution", () => {
  beforeEach(() => { mocks.findMany.mockReset(); mocks.auditCreate.mockReset().mockResolvedValue({}); });

  it("orders scopes NONE < OWN < TEAM < PLANT < COMPANY", () => {
    expect(scopeAtLeast("COMPANY", "PLANT")).toBe(true);
    expect(scopeAtLeast("TEAM", "PLANT")).toBe(false);
    expect(scopeAtLeast("OWN", "OWN")).toBe(true);
    expect(scopeAtLeast("NONE", "OWN")).toBe(false);
  });

  it("applies an allowed override and falls back to the default otherwise", () => {
    expect(resolveScope("MANAGER", "leave.approve", null)).toBe("TEAM");
    expect(resolveScope("MANAGER", "leave.approve", "PLANT")).toBe("PLANT");
    expect(resolveScope("HR", "payroll.approve", "COMPANY")).toBe("COMPANY");
    // TEAM is not a valid scope for running payroll: the stored row is ignored.
    expect(resolveScope("HR", "payroll.run", "TEAM")).toBe("COMPANY");
    // Labour providers can never be widened beyond OWN.
    expect(resolveScope("CONTRACTOR", "employees.view", "COMPANY")).toBe("NONE");
  });

  it("never lets an override lower the administrator's permissions.manage", () => {
    expect(isLocked("ADMIN", "permissions.manage")).toBe(true);
    expect(isLocked("HR", "permissions.manage")).toBe(false);
    expect(resolveScope("ADMIN", "permissions.manage", "NONE")).toBe("COMPANY");
    expect(allowedScopes("ADMIN", "permissions.manage")).toEqual(["COMPANY"]);
  });

  it("reads overrides once per session object and resolves them", async () => {
    mocks.findMany.mockResolvedValue([{ permission: "leave.approve", scope: "NONE" }, { permission: "permissions.manage", scope: "NONE" }]);
    const session = { companyId: "c", role: "ADMIN" as const, sub: "u" };
    expect(await permissionScope(session, "leave.approve")).toBe("NONE");
    expect(await permissionScope(session, "payroll.run")).toBe("COMPANY");
    expect(await permissionScope(session, "permissions.manage")).toBe("COMPANY");
    expect(mocks.findMany).toHaveBeenCalledTimes(1);
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { companyId: "c", role: "ADMIN" } }));
    await permissionScope({ ...session }, "leave.approve");
    expect(mocks.findMany).toHaveBeenCalledTimes(2);
  });

  it("requirePermission returns the scope or throws 403 and audits the denial", async () => {
    mocks.findMany.mockResolvedValue([{ permission: "reports.view", scope: "PLANT" }]);
    const manager = { companyId: "c", role: "MANAGER" as const, sub: "m" };
    expect(await requirePermission(manager, "reports.view")).toBe("PLANT");
    expect(await requirePermission(manager, "reports.view", "PLANT")).toBe("PLANT");
    await expect(requirePermission(manager, "reports.view", "COMPANY")).rejects.toMatchObject({ status: 403 });
    await expect(requirePermission(manager, "payroll.run")).rejects.toBeInstanceOf(ApiError);
    expect(mocks.auditCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ action: "ACCESS_DENIED", entity: "Permission" }) }));
  });
});

describe("plant-scope helpers", () => {
  it("intersects fragments and drops empty ones", () => {
    expect(allOf({}, {})).toEqual({});
    expect(allOf({ managerId: "m" }, {})).toEqual({ managerId: "m" });
    expect(allOf({ managerId: "m" }, { locationId: { in: ["a"] } })).toEqual({ AND: [{ managerId: "m" }, { locationId: { in: ["a"] } }] });
  });

  it("accepts Indian state/UT codes and common aliases only", () => {
    expect(normalizeStateCode("mh")).toBe("MH");
    expect(normalizeStateCode("OR")).toBe("OD");
    expect(normalizeStateCode("TG")).toBe("TS");
    expect(normalizeStateCode("XX")).toBeNull();
    expect(normalizeStateCode("Maharashtra")).toBeNull();
  });
});
