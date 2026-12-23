import { describe, expect, it } from "vitest";
import {
  AGE_ACTION_DAYS, AGE_WATCH_DAYS, ageTone, countTone, expiryTone, incidentTone, intersectPlants, isSectionKey, lockTone,
  monthLabel, payrollLabel, payrollTone, returnDueDate, returnTone, shiftMonth, worstTone,
} from "../src/lib/control-tower";

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

describe("control tower tone rules", () => {
  it("countTone uses inclusive thresholds and ignores missing ones", () => {
    expect(countTone(0, { watch: 1 })).toBe("ok");
    expect(countTone(1, { watch: 1 })).toBe("watch");
    expect(countTone(4, { watch: 1, action: 5 })).toBe("watch");
    expect(countTone(5, { watch: 1, action: 5 })).toBe("action");
    expect(countTone(1, { action: 1 })).toBe("action");
    expect(countTone(100, {})).toBe("ok");
  });

  it("worstTone ranks action > watch > ok > info", () => {
    expect(worstTone([])).toBe("ok");
    expect(worstTone(["info", "ok"])).toBe("ok");
    expect(worstTone(["ok", "watch", "info"])).toBe("watch");
    expect(worstTone(["watch", "action", "ok"])).toBe("action");
  });

  it("ageTone: watch from 3 days, action from 7", () => {
    expect(AGE_WATCH_DAYS).toBe(3);
    expect(AGE_ACTION_DAYS).toBe(7);
    expect(ageTone(null)).toBe("ok");
    expect(ageTone(2)).toBe("ok");
    expect(ageTone(3)).toBe("watch");
    expect(ageTone(6)).toBe("watch");
    expect(ageTone(7)).toBe("action");
  });

  it("lockTone: locked ok, in progress watch, not started action", () => {
    expect(lockTone("LOCKED")).toBe("ok");
    expect(lockTone("HR_PREPARED")).toBe("watch");
    expect(lockTone("DEPT_VERIFIED")).toBe("watch");
    expect(lockTone("LOCK_REQUESTED")).toBe("watch");
    expect(lockTone("OPEN")).toBe("action");
    expect(lockTone(null)).toBe("action");
  });

  it("payrollTone and payrollLabel follow the run's status", () => {
    const run = (status: "DRAFT" | "PROCESSING" | "COMPLETED" | "LOCKED" | "FAILED", approvedAt: Date | null = null, paidAt: Date | null = null) => ({ status, approvedAt, paidAt });
    expect([payrollTone(null), payrollLabel(null)]).toEqual(["action", "Not run"]);
    expect([payrollTone(run("DRAFT")), payrollLabel(run("DRAFT"))]).toEqual(["action", "Draft"]);
    expect([payrollTone(run("FAILED")), payrollLabel(run("FAILED"))]).toEqual(["action", "Failed"]);
    expect([payrollTone(run("PROCESSING")), payrollLabel(run("PROCESSING"))]).toEqual(["watch", "Processing"]);
    expect([payrollTone(run("COMPLETED")), payrollLabel(run("COMPLETED"))]).toEqual(["watch", "Calculated, awaiting approval"]);
    expect([payrollTone(run("LOCKED", new Date())), payrollLabel(run("LOCKED", new Date()))]).toEqual(["ok", "Approved"]);
    expect([payrollTone(run("LOCKED", new Date(), new Date())), payrollLabel(run("LOCKED", new Date(), new Date()))]).toEqual(["ok", "Paid"]);
  });

  it("returnTone: PF/ESI escalate after the 15th of the next month, PT never escalates", () => {
    expect(returnDueDate("2026-11").toISOString().slice(0, 10)).toBe("2026-12-15");
    expect(returnDueDate("2026-12").toISOString().slice(0, 10)).toBe("2027-01-15");
    expect(returnTone("PF_ECR", null, day("2026-12-15"), "2026-11")).toBe("watch");
    expect(returnTone("PF_ECR", null, day("2026-12-16"), "2026-11")).toBe("action");
    expect(returnTone("ESI_RETURN", "GENERATED", day("2026-12-20"), "2026-11")).toBe("action");
    expect(returnTone("PT_RETURN", null, day("2026-12-31"), "2026-11")).toBe("watch");
    expect(returnTone("PF_ECR", "FILED", day("2026-12-31"), "2026-11")).toBe("ok");
    expect(returnTone("PT_RETURN", "PAID", day("2026-12-31"), "2026-11")).toBe("ok");
  });

  it("expiryTone and incidentTone", () => {
    expect(expiryTone(0, 0)).toBe("ok");
    expect(expiryTone(0, 2)).toBe("watch");
    expect(expiryTone(1, 0)).toBe("action");
    expect(incidentTone({})).toBe("ok");
    expect(incidentTone({ LOW: 0 })).toBe("ok");
    expect(incidentTone({ LOW: 2, MEDIUM: 1 })).toBe("watch");
    expect(incidentTone({ LOW: 2, HIGH: 1 })).toBe("action");
    expect(incidentTone({ CRITICAL: 1 })).toBe("action");
  });
});

describe("control tower helpers", () => {
  it("intersects plant lists (null = all)", () => {
    expect(intersectPlants(null, null)).toBeNull();
    expect(intersectPlants(null, ["a"])).toEqual(["a"]);
    expect(intersectPlants(["a", "b"], null)).toEqual(["a", "b"]);
    expect(intersectPlants(["a", "b"], ["b", "c"])).toEqual(["b"]);
    expect(intersectPlants(["a"], ["c"])).toEqual([]);
  });

  it("shifts and labels months", () => {
    expect(shiftMonth("2026-01", -1)).toBe("2025-12");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(monthLabel("2026-11")).toBe("Nov 2026");
  });

  it("knows its section keys", () => {
    expect(isSectionKey("workforce")).toBe(true);
    expect(isSectionKey("safety")).toBe(true);
    expect(isSectionKey("payroll ")).toBe(false);
    expect(isSectionKey(undefined)).toBe(false);
  });
});
