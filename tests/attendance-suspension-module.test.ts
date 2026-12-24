import { describe, expect, it, vi } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
vi.mock("@/lib/db", () => ({ db: {} }));

import { attendanceSuspensions } from "../src/lib/attendance-suspension";

/**
 * The attendance suspension helper lives in src/lib (it is used by the lock
 * library and the attendance register); library code must not import from
 * src/app, so no src/lib module may reach the old route-folder path.
 */
const LIB = join(process.cwd(), "src", "lib");
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe("attendance suspension module", () => {
  it("is exported from src/lib and the old route-folder file is gone", () => {
    expect(typeof attendanceSuspensions).toBe("function");
    expect(existsSync(join(process.cwd(), "src", "app", "api", "attendance", "suspension.ts"))).toBe(false);
  });

  it("is not imported from app code by any library module", () => {
    const offenders = sources(LIB).filter((path) => /from\s+["']@\/app\/api\/attendance\/suspension["']/.test(readFileSync(path, "utf8")));
    expect(offenders).toEqual([]);
    expect(readFileSync(join(LIB, "attendance-lock.ts"), "utf8")).toMatch(/from "\.\/attendance-suspension"/);
  });

  it("returns nothing for a viewer with no employee and no company-wide scope", async () => {
    const db = { disciplinaryCase: { findMany: vi.fn(async () => []) } };
    const result = await attendanceSuspensions(db as never, { companyId: "c", employeeId: null, companyWide: false, from: new Date("2026-01-01"), to: new Date("2026-01-31") });
    expect(result.suspendedDays).toEqual([]);
    expect(result.suspendedEmployees).toEqual([]);
    expect(result.isSuspended("e1", "2026-01-05")).toBe(false);
  });
});
