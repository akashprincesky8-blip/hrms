import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import {
  PERIOD_STATUSES, lockedMonthOf, missingDepartments, payrollUnlockBlock, readVerifications, scopeConflict, statusAfterVerify,
  summarizeExceptions, transitionError, type LockAction,
} from "../src/lib/attendance-lock";

describe("attendance lock transition rules", () => {
  const allowed: Record<LockAction, string> = { prepare: "OPEN", verify: "HR_PREPARED", "request-lock": "DEPT_VERIFIED", "request-unlock": "LOCKED" };

  it("allows each action only from its one status", () => {
    for (const action of Object.keys(allowed) as LockAction[]) {
      for (const status of PERIOD_STATUSES) {
        const error = transitionError(action, status);
        if (status === allowed[action]) expect(error).toBeNull();
        else expect(error, `${action} from ${status}`).toEqual(expect.any(String));
      }
    }
  });

  it("explains the common refusals", () => {
    expect(transitionError("prepare", "LOCKED")).toMatch(/already locked/);
    expect(transitionError("prepare", "HR_PREPARED")).toMatch(/already prepared/);
    expect(transitionError("verify", "OPEN")).toMatch(/not prepared/);
    expect(transitionError("request-lock", "HR_PREPARED")).toMatch(/Every department must sign off/);
    expect(transitionError("request-lock", "LOCK_REQUESTED")).toMatch(/already waiting/);
    expect(transitionError("request-unlock", "DEPT_VERIFIED")).toMatch(/Only a locked month/);
  });

  it("completes verification only when every department (including 'no department') signed", () => {
    const signed = [{ departmentId: "d1", userId: "u", at: "2025-01-01T00:00:00Z", note: null }];
    expect(missingDepartments(["d1", "d2", null], signed)).toEqual(["d2", null]);
    expect(statusAfterVerify(["d1", "d2", null], signed)).toBe("HR_PREPARED");
    const all = [...signed, { departmentId: "d2", userId: "u", at: "x", note: null }, { departmentId: null, userId: "u", at: "x", note: "HR on behalf" }];
    expect(statusAfterVerify(["d1", "d2", null], all)).toBe("DEPT_VERIFIED");
    expect(statusAfterVerify([], [])).toBe("HR_PREPARED");
  });

  it("reads stored sign-offs defensively", () => {
    expect(readVerifications(null)).toEqual([]);
    expect(readVerifications({ departmentId: "d1" })).toEqual([]);
    expect(readVerifications([{ departmentId: "d1", userId: "u", at: "t", note: "ok" }, { userId: 5 }, "junk", { userId: "u2", at: "t" }])).toEqual([
      { departmentId: "d1", userId: "u", at: "t", note: "ok" },
      { departmentId: null, userId: "u2", at: "t", note: null },
    ]);
  });

  it("keeps a month either company-wide or plant-wise", () => {
    expect(scopeConflict(null, [], "2025-01")).toBeNull();
    expect(scopeConflict("p1", [], "2025-01")).toBeNull();
    expect(scopeConflict("p2", [{ locationId: "p1" }], "2025-01")).toBeNull();
    expect(scopeConflict(null, [{ locationId: "p1" }], "2025-01")).toMatch(/plant by plant/);
    expect(scopeConflict("p1", [{ locationId: null }], "2025-01")).toMatch(/whole company/);
  });

  it("refuses unlocking once payroll is calculated, approved or paid", () => {
    expect(payrollUnlockBlock(null, "2025-01")).toBeNull();
    expect(payrollUnlockBlock({ status: "DRAFT", approvedAt: null, paidAt: null }, "2025-01")).toBeNull();
    expect(payrollUnlockBlock({ status: "FAILED", approvedAt: null, paidAt: null }, "2025-01")).toBeNull();
    expect(payrollUnlockBlock({ status: "PROCESSING", approvedAt: null, paidAt: null }, "2025-01")).toMatch(/being processed/);
    expect(payrollUnlockBlock({ status: "COMPLETED", approvedAt: null, paidAt: null }, "2025-01")).toMatch(/discard the calculation/);
    expect(payrollUnlockBlock({ status: "LOCKED", approvedAt: new Date(), paidAt: null }, "2025-01")).toMatch(/can never be unlocked/);
    expect(payrollUnlockBlock({ status: "COMPLETED", approvedAt: null, paidAt: new Date() }, "2025-01")).toMatch(/can never be unlocked/);
  });

  it("recognises the database lock error and summarises exceptions", () => {
    expect(lockedMonthOf(new Error("Invalid `prisma.attendanceRecord.update()` invocation: Attendance for 2025-03 is locked"))).toBe("2025-03");
    expect(lockedMonthOf(new Error("HRMS_PAYROLL_PERIOD_LOCKED"))).toBeNull();
    expect(lockedMonthOf(undefined)).toBeNull();
    expect(summarizeExceptions({ REGULARIZATION: 2, LATE_ADJUSTMENT: 0, LEAVE: 0, OVERTIME: 1, GATE_PASS: 0, INCOMPLETE_PUNCH: 3 }))
      .toBe("2 × pending regularization, 1 × pending overtime, 3 × incomplete punch");
  });
});
