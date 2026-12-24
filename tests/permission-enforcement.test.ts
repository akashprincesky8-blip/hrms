import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { PERMISSION_KEYS } from "../src/lib/permissions";
import { isEnforced, UNENFORCED_PERMISSIONS } from "../src/lib/permission-enforcement";

/**
 * The "not enforced yet" list on Settings > Permissions must stay true: a key
 * on it may not be used anywhere in src/ except the catalogue itself (and
 * this list). When code starts checking a key (requirePermission,
 * permissionScope, a dataset permission, a ?for= option list...), this test
 * fails until the key is removed from src/lib/permission-enforcement.ts.
 */
const SRC = join(process.cwd(), "src");
const SKIP = new Set([join("lib", "permissions.ts"), join("lib", "permission-enforcement.ts")]);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) && !SKIP.has(relative(SRC, path)) ? [path] : [];
  });
}

describe("permissions not enforced yet", () => {
  const files = sources(SRC).map((path) => ({ path: relative(process.cwd(), path).split(sep).join("/"), text: readFileSync(path, "utf8") }));

  it("lists only catalogue keys", () => {
    expect(files.length).toBeGreaterThan(100);
    for (const key of UNENFORCED_PERMISSIONS) expect(PERMISSION_KEYS, key).toContain(key);
    expect(isEnforced("employees.view")).toBe(true);
    // The list may be empty (every key enforced); when it is not, its keys report as not enforced.
    for (const key of UNENFORCED_PERMISSIONS) expect(isEnforced(key)).toBe(false);
  });

  it("lists no key that src/ uses", () => {
    const used: string[] = [];
    for (const key of UNENFORCED_PERMISSIONS) {
      const literal = new RegExp(`["'\`]${key.replace(/\./g, "\\.")}["'\`]`);
      const hits = files.filter((f) => literal.test(f.text)).map((f) => f.path);
      if (hits.length) used.push(`${key} is used in ${hits.join(", ")}: remove it from UNENFORCED_PERMISSIONS`);
    }
    expect(used).toEqual([]);
  });

  it("detects a used key (scanner self-check)", () => {
    const literal = /["'`]finance\.review["'`]/;
    expect(files.some((f) => literal.test(f.text))).toBe(true);
  });
});
