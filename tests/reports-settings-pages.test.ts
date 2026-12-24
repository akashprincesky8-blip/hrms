import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Page-level guards for UI fixes that have no logic of their own to unit test
 * (the repository has no DOM test environment; pages are covered end to end
 * by Playwright). Each check reads the page source and fails if the fix is
 * reverted.
 */
const page = (path: string) => readFileSync(join(process.cwd(), "src/app/(app)", path), "utf8");

/** The body of `name`'s handler, from its declaration to the next blank-line-separated block. */
function handler(source: string, start: RegExp): string {
  const at = source.search(start);
  expect(at, `handler ${start} not found`).toBeGreaterThanOrEqual(0);
  return source.slice(at, at + 600);
}

describe("reports, settings and misc pages", () => {
  it("letter page explains a withheld (pay) body instead of showing it empty", () => {
    const src = page("letters/[id]/page.tsx");
    expect(src).toMatch(/l\.bodyHidden \?/);
    expect(src).toContain("The text of this letter states pay and is not shown to you");
  });

  it("benefits and canteen ask the employee options list for their own permission", () => {
    expect(page("benefits/page.tsx")).toContain("/api/employees?view=options&for=benefits.enrol");
    expect(page("canteen/page.tsx")).toContain("/api/employees?view=options&for=canteen.record");
    expect(page("benefits/page.tsx")).not.toMatch(/view=options"/);
    expect(page("canteen/page.tsx")).not.toMatch(/view=options"/);
  });

  it("settings shows accrual mode and sandwich rule per leave type, and the deduction limit", () => {
    const src = page("settings/page.tsx");
    expect(src).toContain("<th className=\"pr-3\">Accrual mode</th>");
    expect(src).toContain("<th className=\"pr-3\">Sandwich rule</th>");
    expect(src).toMatch(/t\.accrualMode === "MONTHLY" \? "Monthly" : "Annual"/);
    expect(src).toMatch(/t\.sandwichRule \? "On" : "Off"/);
    expect(src).toMatch(/maxDeductionPercent: Math\.min\(100, Math\.max\(1,/);
    expect(src).toContain("payroll.maxDeductionPercent ?? DEFAULT_MAX_DEDUCTION_PERCENT");
  });

  it("letter templates and appraisal cycles confirm before deleting", () => {
    const letters = handler(page("settings/letters/page.tsx"), /const remove = \(\) => \{/);
    expect(letters.indexOf("window.confirm(")).toBeGreaterThan(0);
    expect(letters.indexOf("window.confirm(")).toBeLessThan(letters.indexOf("removeConfirmed()"));
    const cycles = handler(page("performance/cycles/page.tsx"), /async function remove\(cycle: Cycle\)/);
    expect(cycles.indexOf("window.confirm(")).toBeGreaterThan(0);
    expect(cycles.indexOf("window.confirm(")).toBeLessThan(cycles.indexOf("del("));
  });

  it("uses the shared money and date formatters on the report builder, control tower and scheduler", () => {
    const builder = page("reports/builder/page.tsx");
    expect(builder).not.toMatch(/toLocaleString\(/);
    expect(builder).toMatch(/type === "money" && typeof v === "number"\) return fmtMoney\(v\)/);
    expect(builder).toMatch(/type === "date" && typeof v === "string"\) return fmtDate\(v\)/);
    expect(page("control-tower/page.tsx")).not.toMatch(/new Intl\.NumberFormat/);
    expect(page("settings/scheduler/scheduler-panel.tsx")).not.toMatch(/toLocaleString\(/);
  });

  it("permissions screen marks keys no code enforces", () => {
    const src = page("settings/permissions/page.tsx");
    expect(src).toContain("isEnforced(row.key)");
    expect(src).toContain("Not enforced yet");
  });
});
