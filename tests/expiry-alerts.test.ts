import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));

import { alreadyAlerted, expiryStatus, leadDaysFor, readAlertPolicy, windowStart } from "../src/lib/expiry-alerts";

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const iso = (date: Date) => date.toISOString().slice(0, 10);

describe("alert policy", () => {
  it("reads lead days per kind with the company default, then 30", () => {
    expect(readAlertPolicy(null)).toEqual({ documents: 30, certificates: 30, skills: 30, licences: 30, default: 30 });
    expect(readAlertPolicy({ default: 10, licences: 60 })).toEqual({ documents: 10, certificates: 10, skills: 10, licences: 60, default: 10 });
    expect(readAlertPolicy({ documents: 0 }).documents).toBe(0);
  });

  it("ignores invalid values instead of failing", () => {
    expect(readAlertPolicy({ documents: -1, certificates: "x", skills: 2.5, licences: 9999 })).toEqual({ documents: 30, certificates: 30, skills: 30, licences: 30, default: 30 });
    expect(readAlertPolicy([1, 2] as never).default).toBe(30);
    expect(readAlertPolicy("nonsense" as never).default).toBe(30);
    const p = readAlertPolicy({ documents: 1, certificates: 2, skills: 3, licences: 4 });
    expect([leadDaysFor(p, "DOCUMENT"), leadDaysFor(p, "CERTIFICATE"), leadDaysFor(p, "SKILL"), leadDaysFor(p, "CONTRACTOR_LICENCE")]).toEqual([1, 2, 3, 4]);
  });
});

describe("expiry windows", () => {
  const on = d("2026-06-01");
  it("is DUE within the lead days and EXPIRED after the expiry day", () => {
    expect(expiryStatus(d("2026-06-20"), on, 30)).toEqual({ status: "DUE", daysLeft: 19 });
    expect(expiryStatus(d("2026-07-20"), on, 30)).toEqual({ status: null, daysLeft: 49 });
    expect(expiryStatus(on, on, 0)).toEqual({ status: "DUE", daysLeft: 0 });
    expect(expiryStatus(d("2026-05-31"), on, 30)).toEqual({ status: "EXPIRED", daysLeft: -1 });
    // A timestamp (EmployeeSkill.expiryAt) counts by its calendar day.
    expect(expiryStatus(new Date("2026-06-02T15:00:00.000Z"), on, 0).status).toBeNull();
  });

  it("covers a window once; a renewal or the expiry opens a new one", () => {
    const expires = d("2026-06-20");
    expect(iso(windowStart(expires, "DUE", 30))).toBe("2026-05-21");
    expect(iso(windowStart(expires, "EXPIRED", 30))).toBe("2026-06-21");
    expect(alreadyAlerted(null, expires, "DUE", 30)).toBe(false);
    expect(alreadyAlerted(d("2026-05-25"), expires, "DUE", 30)).toBe(true);
    expect(alreadyAlerted(d("2026-05-25"), expires, "EXPIRED", 30)).toBe(false);
    expect(alreadyAlerted(d("2026-06-21"), expires, "EXPIRED", 30)).toBe(true);
    // Renewed to next year: last year's alert no longer counts.
    expect(alreadyAlerted(d("2026-05-25"), d("2027-06-20"), "DUE", 30)).toBe(false);
  });
});
