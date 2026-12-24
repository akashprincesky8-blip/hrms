import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";

const state = vi.hoisted(() => ({
  buckets: new Map<string, { count: number; windowStart: Date }>(),
  user: null as null | Record<string, unknown>,
  web: null as null | { sub: string; companyId: string; tokenVersion?: number; loginMethod?: string },
  punch: null as null | { sub: string; companyId: string; tokenVersion?: number; loginMethod?: string },
  revoked: [] as unknown[],
}));

vi.mock("@/lib/db", () => ({
  db: {
    user: {
      findUnique: async ({ where }: { where: { email?: string } }) => (state.user && state.user.email === where.email ? state.user : null),
      update: async () => state.user,
      updateMany: async (args: unknown) => { state.revoked.push(args); return { count: 1 }; },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ user: { update: async () => state.user } }),
  },
}));
vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth")>("@/lib/auth");
  return { ...actual, getSession: async () => state.web, getPunchSession: async () => state.punch ?? state.web };
});
vi.mock("@/lib/audit", () => ({ writeAudit: vi.fn(async () => undefined) }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));
vi.mock("@/lib/push", () => ({ dispatchPendingPush: vi.fn(async () => undefined) }));
// The real PostgreSQL buckets, in memory (same fixed-window semantics).
vi.mock("@/lib/ratelimit-server", () => ({
  sharedRateLimit: async (key: string, max: number, windowMs: number, options?: { consume?: boolean }) => {
    const now = Date.now();
    let bucket = state.buckets.get(key);
    if (!bucket || bucket.windowStart.getTime() <= now - windowMs) bucket = { count: 0, windowStart: new Date(now) };
    if (options?.consume === false) return { allowed: bucket.count < max, remaining: Math.max(0, max - bucket.count), windowStart: bucket.windowStart };
    if (bucket.count >= max) return { allowed: false, remaining: 0, retryAfterSeconds: 60 };
    bucket.count++;
    state.buckets.set(key, bucket);
    return { allowed: true, remaining: max - bucket.count, windowStart: bucket.windowStart };
  },
  releaseRateLimit: async (key: string) => {
    const bucket = state.buckets.get(key);
    if (bucket && bucket.count > 0) bucket.count--;
  },
}));

import { POST as login } from "../src/app/api/auth/login/route";
import { POST as logout } from "../src/app/api/auth/logout/route";
import { expiredSessionRedirect, safeNextPath } from "../src/lib/client";
import { LOGIN_FAILURE_BUDGET, loginDelayMs, MAX_LOGIN_DELAY_MS } from "../src/lib/ratelimit";
import { demoSeedRefusal } from "../prisma/seed-guard";

const ORIGIN = "https://hr.example.test";

describe("post-login redirect (security L1)", () => {
  it("keeps same-origin paths with their query and hash", () => {
    expect(safeNextPath("/leave?tab=mine#new", ORIGIN)).toBe("/leave?tab=mine#new");
    expect(safeNextPath("/payroll/runs", ORIGIN)).toBe("/payroll/runs");
  });

  it("rejects every off-site or looping target", () => {
    for (const next of [
      "//evil.example", "/\\evil.example", "\\\\evil.example", "/%5Cevil.example", "/%2F%2Fevil.example",
      "https://evil.example/x", "javascript:alert(1)", "evil.example", "", null, undefined,
      "/login", "/login?next=/x", "/%E0%A4%A", // malformed escape
    ]) {
      expect(safeNextPath(next, ORIGIN), String(next)).toBeNull();
    }
  });
});

describe("expired-session redirect for api() 401s", () => {
  const at = (pathname: string, search = "") => ({ pathname, search, origin: ORIGIN });

  it("sends an app page back to sign-in with its own path as next", () => {
    expect(expiredSessionRedirect("/api/leave", at("/leave", "?tab=mine"))).toBe(`/login?expired=1&next=${encodeURIComponent("/leave?tab=mine")}`);
  });

  it("leaves sign-in, terminal, kiosk and platform flows alone", () => {
    expect(expiredSessionRedirect("/api/auth/login", at("/login"))).toBeNull();
    expect(expiredSessionRedirect("/api/auth/password", at("/change-password"))).toBeNull();
    expect(expiredSessionRedirect("/api/attendance/check-in", at("/attendance-app"))).toBeNull();
    expect(expiredSessionRedirect("/api/punch", at("/clock"))).toBeNull();
    expect(expiredSessionRedirect("/api/platform/organizations", at("/platform"))).toBeNull();
    expect(expiredSessionRedirect("/api/attendance/terminal", at("/dashboard"))).toBeNull();
  });
});

describe("login delay and failure budgets (security L5)", () => {
  it("lets the first three failures through and then doubles, capped", () => {
    expect([0, 1, 2].map((n) => loginDelayMs({ recentEmailFailures: n }))).toEqual([0, 0, 0]);
    expect([3, 4, 5, 6, 7, 40].map((n) => loginDelayMs({ recentEmailFailures: n }))).toEqual([500, 1000, 2000, 4000, 4000, 4000]);
  });

  it("adds a slowdown for a spent company or global budget, within the cap", () => {
    expect(loginDelayMs({ recentEmailFailures: 0, companyOverBudget: true })).toBe(2000);
    expect(loginDelayMs({ recentEmailFailures: 0, companyOverBudget: true, globalOverBudget: true })).toBe(4000);
    expect(loginDelayMs({ recentEmailFailures: 50, companyOverBudget: true, globalOverBudget: true })).toBe(MAX_LOGIN_DELAY_MS);
  });

  describe("login route", () => {
    const password = "Right-Password-1";
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;

    beforeEach(() => {
      state.buckets.clear();
      state.user = {
        id: "u1", email: "asha@example.test", role: "EMPLOYEE", companyId: "c1", isActive: true, tokenVersion: 0,
        mustChangePassword: false, passwordHash: bcrypt.hashSync(password, 4), employee: null, company: { isSuspended: false },
      };
      delays.length = 0;
      // Record deliberate delays instead of waiting them out.
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
        if (ms && ms > 0) { delays.push(ms); fn(); return 0 as unknown as ReturnType<typeof setTimeout>; }
        return realSetTimeout(fn, ms);
      }) as typeof setTimeout);
    });
    afterEach(() => vi.restoreAllMocks());

    const attempt = (pw: string, email = "asha@example.test") => login(new Request("http://app.test/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password: pw }),
    }), undefined);

    const count = (key: string) => [...state.buckets.entries()].find(([k]) => k === key)?.[1].count ?? 0;

    it("counts failures against the company and global budgets", async () => {
      expect((await attempt("wrong")).status).toBe(401);
      expect((await attempt("wrong", "nobody@example.test")).status).toBe(401);
      expect(count("login-fail-company:c1")).toBe(1);
      expect(count("login-fail-global")).toBe(2);
      expect((await attempt(password)).status).toBe(200);
      expect(count("login-fail-global")).toBe(2);
    });

    it("slows down repeated failures on one email", async () => {
      for (let i = 0; i < 5; i++) await attempt("wrong");
      expect(delays).toEqual([500, 1000]);
    });

    it("slows a spent company budget down but never locks the right password out", async () => {
      state.buckets.set("login-fail-company:c1", { count: LOGIN_FAILURE_BUDGET.perCompany, windowStart: new Date() });
      const response = await attempt(password);
      expect(response.status).toBe(200);
      expect(delays).toEqual([2000]);
    });

    it("refuses an oversized body without reading it", async () => {
      const big = new Request("http://app.test/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "a@b.test", password: "x".repeat(20_000) }) });
      expect((await login(big, undefined)).status).toBe(413);
      const malformed = new Request("http://app.test/api/auth/login", { method: "POST", body: "{nope" });
      expect((await login(malformed, undefined)).status).toBe(400);
    });
  });
});

describe("demo seed guard (audit D8)", () => {
  it("allows only databases on this machine", () => {
    for (const url of [
      "postgresql://u:p@localhost:5432/db", "postgresql://u:p@127.0.0.1/db", "postgresql://u:p@[::1]:5432/db",
      "postgresql://nupurhrms:nupurhrms@localhost:55432/nupurhrms?schema=public",
      "postgresql://u:p@localhost/db?host=/var/run/postgresql",
      "mysql://root:root@127.0.0.1:3306/hrms_demo", "mysql://u:p@localhost:3306/hrms_e2e",
      "mysql://u:p@localhost/db?socket=/var/run/mysqld/mysqld.sock",
    ]) {
      expect(demoSeedRefusal({ DATABASE_URL: url }), url).toBeNull();
    }
  });

  it("refuses remote, ambiguous or missing databases unless explicitly allowed", () => {
    for (const url of ["postgresql://u:p@db:5432/db", "postgresql://u:p@prod.example.com/db", "postgresql://u:p@localhost.evil.example/db", "postgresql://u:p@localhost/db?host=prod.example.com", "mysql://u:p@db.example.com:3306/hrlast", "mysql://u:p@db:3306/db?socket=/tmp/mysql.sock&host=prod.example.com", "not a url", undefined]) {
      expect(demoSeedRefusal({ DATABASE_URL: url }), String(url)).toMatch(/./);
    }
    expect(demoSeedRefusal({ DATABASE_URL: "postgresql://u:p@db:5432/db", ALLOW_DEMO_SEED: "true" })).toBeNull();
    expect(demoSeedRefusal({ DATABASE_URL: "postgresql://u:p@db:5432/db", ALLOW_DEMO_SEED: "1" })).toMatch(/ALLOW_DEMO_SEED=true/);
  });
});

describe("webauthn relying party in production", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("fails closed without WEBAUTHN_RP_ID and keeps working when it is set", { timeout: 60_000 }, async () => {
    const { relyingParty } = await import("../src/lib/webauthn");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("WEBAUTHN_RP_ID", "");
    expect(() => relyingParty(new Request("https://evil.example/x", { headers: { host: "evil.example" } }))).toThrow(/WEBAUTHN_RP_ID/);
    vi.stubEnv("WEBAUTHN_RP_ID", "hr.example.com");
    expect(relyingParty(new Request("https://evil.example/x", { headers: { host: "evil.example" } })).rpID).toBe("hr.example.com");
  });
});

describe("logout revokes the session token (security L4)", () => {
  beforeEach(() => { state.revoked.length = 0; state.web = null; state.punch = null; });
  const out = (query = "") => logout(new Request(`http://app.test/api/auth/logout${query}`, { method: "POST" }), undefined);

  it("bumps the live token's version, which signs out the user's other sessions too", async () => {
    state.web = { sub: "u1", companyId: "c1", tokenVersion: 3 };
    const response = await out();
    expect(response.status).toBe(200);
    expect(response.headers.get("set-cookie")).toContain("nupurhrms_session=;");
    expect(state.revoked).toEqual([{ where: { id: "u1", tokenVersion: 3 }, data: { tokenVersion: { increment: 1 } } }]);
  });

  it("leaves tokenVersion alone for a terminal-only sign-out or no session", async () => {
    state.web = { sub: "hr", companyId: "c1", tokenVersion: 0 };
    state.punch = { sub: "worker", companyId: "c1", loginMethod: "code" };
    expect((await out("?scope=terminal")).status).toBe(200);
    state.web = null;
    state.punch = null;
    expect((await out()).status).toBe(200);
    expect(state.revoked).toEqual([]);
  });
});
