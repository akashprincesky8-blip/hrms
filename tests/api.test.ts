import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ session: null as null | { sub: string; role: string; mustChangePassword?: boolean } }));
vi.mock("@/lib/auth", () => ({ getFreshSession: async () => state.session, getPunchSession: async () => state.session, TERMINAL_COOKIE: "nupurhrms_terminal", SESSION_COOKIE: "nupurhrms_session" }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));
import { ApiError, handle, jsonError, requireAuth } from "../src/lib/api";

beforeEach(() => { state.session = { sub: "u", role: "ADMIN" }; });

describe("API authentication and error handling", () => {
  it("enforces authentication, roles and temporary-password restrictions", async () => {
    state.session = null;
    await expect(requireAuth()).rejects.toMatchObject({ status: 401 });
    state.session = { sub: "u", role: "EMPLOYEE" };
    await expect(requireAuth(["ADMIN"])).rejects.toMatchObject({ status: 403 });
    state.session = { sub: "u", role: "ADMIN", mustChangePassword: true };
    await expect(requireAuth()).rejects.toMatchObject({ status: 403 });
    await expect(requireAuth(["ADMIN"], { allowPasswordChange: true })).resolves.toMatchObject({ sub: "u" });
  });

  it("rejects cross-origin mutations and permits same-host requests", async () => {
    const endpoint = handle(async () => Response.json({ ok: true }));
    const make = (headers: Record<string, string>) => new Request("https://app.test/api", { method: "POST", headers });
    expect((await endpoint(make({ "sec-fetch-site": "cross-site" }), undefined)).status).toBe(403);
    expect((await endpoint(make({ origin: "not a url" }), undefined)).status).toBe(403);
    expect((await endpoint(make({ origin: "https://evil.test", host: "app.test" }), undefined)).status).toBe(403);
    expect((await endpoint(make({ origin: "https://app.test", host: "app.test" }), undefined)).status).toBe(200);
    expect((await endpoint(make({ origin: "https://public.test", "x-forwarded-host": "public.test" }), undefined)).status).toBe(200);
    expect((await endpoint(make({ "sec-fetch-site": "same-origin" }), undefined)).status).toBe(200);
    expect((await endpoint(new Request("https://app.test/api"), undefined)).status).toBe(200);
  });

  it("maps expected failures without leaking unexpected errors", async () => {
    for (const [error, status] of [[new ApiError(418, "controlled"), 418], [{ code: "P2002" }, 409], [{ code: "P2034" }, 409], [{ code: "P2025" }, 404], [new Error("HRMS_PAYROLL_PERIOD_LOCKED"), 409], [new Error("secret"), 500]] as const) {
      const endpoint = handle(async () => { throw error; });
      const response = await endpoint(new Request("http://app.test/api"), undefined);
      expect(response.status).toBe(status);
      if (status === 500) expect((await response.json()).error).not.toContain("secret");
    }
    expect(jsonError("bad").status).toBe(400);
  });
});
