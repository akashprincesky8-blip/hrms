import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({ cookies: vi.fn() }));
vi.mock("../src/lib/db", () => ({ db: {} }));

import { sessionSecret } from "../src/lib/session-secret";
import { signSession, verifySessionToken } from "../src/lib/auth";

afterEach(() => vi.unstubAllEnvs());

describe("session security", () => {
  it("signs and verifies a session, but rejects a tampered token", async () => {
    vi.stubEnv("SESSION_SECRET", "unit-test-secret-that-is-longer-than-32-characters");
    const token = await signSession({
      sub: "user-1", email: "person@example.test", role: "EMPLOYEE",
      companyId: "company-1", employeeId: "employee-1", name: "Test Person",
    });
    expect((await verifySessionToken(token))?.sub).toBe("user-1");
    const tail = token.endsWith("a") ? "b" : "a";
    expect(await verifySessionToken(`${token.slice(0, -1)}${tail}`)).toBeNull();
  });

  it("refuses a missing or weak production secret", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SESSION_SECRET", "short");
    expect(() => sessionSecret()).toThrow(/at least 32 characters/);
  });
});
