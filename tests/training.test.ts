import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import { addMonthsDateOnly, certificateExpiry, certificateState, complianceGaps, programApplies, retrainingDue, skillMatrix } from "../src/lib/training";

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const iso = (date: Date | null) => (date ? date.toISOString().slice(0, 10) : null);

describe("certificate validity", () => {
  it("adds calendar months and clamps to the month end", () => {
    expect(iso(addMonthsDateOnly(d("2026-01-15"), 12))).toBe("2027-01-15");
    expect(iso(addMonthsDateOnly(d("2026-01-31"), 1))).toBe("2026-02-28");
    expect(iso(addMonthsDateOnly(d("2028-01-31"), 1))).toBe("2028-02-29");
    expect(iso(addMonthsDateOnly(d("2026-11-30"), 3))).toBe("2027-02-28");
    expect(iso(addMonthsDateOnly(new Date("2026-05-10T18:30:00.000Z"), 6))).toBe("2026-11-10");
  });

  it("expires after validityMonths, or never without one", () => {
    expect(iso(certificateExpiry(d("2026-03-01"), 24))).toBe("2028-03-01");
    expect(certificateExpiry(d("2026-03-01"), null)).toBeNull();
    expect(certificateExpiry(d("2026-03-01"), 0)).toBeNull();
  });

  it("is VALID, DUE within the lead time, EXPIRED after the expiry day", () => {
    const on = d("2026-06-01");
    expect(certificateState({ expiresOn: d("2026-08-01") }, on, 30)).toBe("VALID");
    expect(certificateState({ expiresOn: d("2026-07-01") }, on, 30)).toBe("DUE");
    expect(certificateState({ expiresOn: on }, on, 30)).toBe("DUE");
    expect(certificateState({ expiresOn: d("2026-05-31") }, on, 30)).toBe("EXPIRED");
    expect(certificateState({ expiresOn: null }, on, 30)).toBe("VALID");
    expect(certificateState({ expiresOn: d("2026-05-31"), supersededAt: new Date() }, on, 30)).toBe("SUPERSEDED");
  });

  it("is due for retraining inside the lead time or after expiry only", () => {
    const on = d("2026-06-01");
    expect(retrainingDue({ expiresOn: d("2026-06-20") }, on, 30)).toBe(true);
    expect(retrainingDue({ expiresOn: d("2026-05-01") }, on, 30)).toBe(true);
    expect(retrainingDue({ expiresOn: d("2026-07-02") }, on, 30)).toBe(false);
    expect(retrainingDue({ expiresOn: d("2026-07-02") }, on, 31)).toBe(true);
    expect(retrainingDue({ expiresOn: null }, on, 30)).toBe(false);
    expect(retrainingDue(null, on, 30)).toBe(false);
  });
});

const emp = (id: string, locationId: string | null, departmentId: string | null = "D1") => ({ id, employeeCode: id, firstName: id, lastName: "X", locationId, departmentId });

describe("mandatory compliance", () => {
  it("counts required, compliant, missing and expired per programme, by plant", () => {
    const programs = [{ id: "P", title: "Induction", locationId: null, validityMonths: 12 }, { id: "Q", title: "Plant B", locationId: "B", validityMonths: null }];
    const employees = [emp("a", "A"), emp("b", "B"), emp("c", "A"), emp("n", null)];
    const certs = [
      { employeeId: "a", programId: "P", certifiedOn: d("2026-01-01"), expiresOn: d("2027-01-01") },
      { employeeId: "c", programId: "P", certifiedOn: d("2025-01-01"), expiresOn: d("2026-01-01") },
      { employeeId: "b", programId: "Q", certifiedOn: d("2025-01-01"), expiresOn: null },
    ];
    const assignments = [{ employeeId: "c", programId: "P", status: "ASSIGNED", dueDate: d("2026-07-01"), sessionId: null }];
    const { summary, gaps } = complianceGaps(programs, employees, certs, assignments, d("2026-06-01"));
    expect(summary).toEqual([
      expect.objectContaining({ id: "P", required: 4, compliant: 1, missing: 2, expired: 1, percent: 25 }),
      expect.objectContaining({ id: "Q", required: 1, compliant: 1, missing: 0, percent: 100 }),
    ]);
    expect(gaps.map((g) => [g.employee.id, g.program.id, g.state])).toEqual([["b", "P", "MISSING"], ["c", "P", "EXPIRED"], ["n", "P", "MISSING"]]);
    expect(gaps.find((g) => g.employee.id === "c")?.assignment).toEqual({ status: "ASSIGNED", dueDate: "2026-07-01", sessionId: null });
    expect(programApplies({ locationId: "B" }, { locationId: null })).toBe(false);
  });

  it("treats a certificate valid through its expiry day", () => {
    const { summary } = complianceGaps([{ id: "P", title: "T", locationId: null, validityMonths: 1 }], [emp("a", "A")], [{ employeeId: "a", programId: "P", certifiedOn: d("2026-05-01"), expiresOn: d("2026-06-01") }], [], d("2026-06-01"));
    expect(summary[0].compliant).toBe(1);
  });
});

describe("skill matrix", () => {
  it("scores missing and expired levels as zero and sums the gap per group", () => {
    const skills = [{ id: "S", name: "Welding", category: "MACHINE_OPS", targetLevel: 3 }, { id: "T", name: "QA", category: "QUALITY", targetLevel: 2 }];
    const employees = [emp("a", "A", "D1"), emp("b", "A", "D1"), emp("c", "B", "D2"), emp("z", "B", null)];
    const levels = [
      { employeeId: "a", skillId: "S", level: 4, expiryAt: null, certifiedAt: null },
      { employeeId: "b", skillId: "S", level: 3, expiryAt: d("2026-05-01"), certifiedAt: null },
      { employeeId: "c", skillId: "T", level: 1, expiryAt: d("2026-12-01"), certifiedAt: null },
    ];
    const { rows, gaps } = skillMatrix(skills, employees, levels, d("2026-06-01"), "department", new Map([["D1", "Production"], ["D2", "Quality"]]));
    expect(rows[1].cells[0]).toMatchObject({ level: 3, effective: 0, expired: true, gap: 3 });
    expect(rows[0].cells[0]).toMatchObject({ level: 4, effective: 4, gap: 0 });
    const production = gaps.find((g) => g.groupId === "D1")!;
    expect(production.skills[0]).toMatchObject({ skillId: "S", belowTarget: 1, atTarget: 1, averageLevel: 2, totalGap: 3 });
    expect(production.skills[1]).toMatchObject({ skillId: "T", belowTarget: 2, totalGap: 4 });
    expect(gaps.map((g) => g.groupName)).toEqual(["No department", "Production", "Quality"]);
    const byPlant = skillMatrix(skills, employees, levels, d("2026-06-01"), "plant", new Map([["A", "Plant A"]]));
    expect(byPlant.gaps.map((g) => [g.groupName, g.employees])).toEqual([["Plant A", 2], ["Unknown", 2]]);
  });
});
