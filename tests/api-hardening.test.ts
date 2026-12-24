import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = { key: string; path: string; userId: string | null; status: number | null; body: string | null; createdAt: Date };

const state = vi.hoisted(() => ({
  session: null as null | { sub: string; role: string },
  rows: new Map<string, Row>(),
}));

vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => state.session,
  getPunchSession: async () => state.session,
  TERMINAL_COOKIE: "nupurhrms_terminal",
  SESSION_COOKIE: "nupurhrms_session",
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn() }));
vi.mock("@/lib/push", () => ({ dispatchPendingPush: vi.fn(async () => undefined) }));
vi.mock("@/lib/db", () => {
  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([field, value]) => {
      if (field === "createdAt" && value && typeof value === "object" && "lt" in value) return row.createdAt < (value as { lt: Date }).lt;
      if (value instanceof Date) return (row[field as keyof Row] as Date | null)?.getTime() === value.getTime();
      return row[field as keyof Row] === value;
    });
  return {
    db: {
      idempotencyKey: {
        create: async ({ data }: { data: { key: string; path: string; userId: string } }) => {
          if (state.rows.has(data.key)) throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
          const row: Row = { ...data, status: null, body: null, createdAt: new Date() };
          state.rows.set(data.key, row);
          return row;
        },
        findUnique: async ({ where }: { where: { key: string } }) => state.rows.get(where.key) ?? null,
        update: async ({ where, data }: { where: { key: string }; data: Partial<Row> }) => {
          const row = state.rows.get(where.key)!;
          Object.assign(row, data);
          return row;
        },
        deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
          let count = 0;
          for (const [key, row] of state.rows) if (matches(row, where)) { state.rows.delete(key); count++; }
          return { count };
        },
      },
    },
  };
});

import { ApiError, databaseErrorResponse, handle, IDEMPOTENCY_ABANDONED_MS, isCredentialResponse } from "../src/lib/api";

const KEY = "offline-queue-key-0001";
const post = (key = KEY) => new Request("http://app.test/api/leave", { method: "POST", headers: { "idempotency-key": key } });

beforeEach(() => {
  state.session = { sub: "user-a", role: "EMPLOYEE" };
  state.rows.clear();
});

describe("handle() database error mapping (audit D10)", () => {
  const cases: [label: string, error: unknown, status: number, text: RegExp][] = [
    ["foreign key P2003", { code: "P2003", meta: { field_name: "employeeId" } }, 409, /still in use/],
    ["raw foreign key 1451", { code: "P2010", meta: { code: "1451", message: "Cannot delete or update a parent row: a foreign key constraint fails" } }, 409, /still in use/],
    ["check constraint P2004", { code: "P2004" }, 400, /not allowed/],
    ["check violation errno 3819", { code: "P2010", meta: { code: "3819", message: "Check constraint 'CompOffCredit_amounts' is violated." } }, 400, /not allowed/],
    ["check violation in an unknown Prisma error", new Error('Error occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(Server(MysqlError { code: 3819, message: "Check constraint \'CompOffCredit_amounts\' is violated.", state: "HY000" })), transient: false })'), 400, /not allowed/],
    ["transaction start timeout P2028", { code: "P2028" }, 503, /busy/],
    ["serialization failure P2034", { code: "P2034" }, 409, /changed while you were editing/],
    ["unique P2002", { code: "P2002", meta: { target: ["companyId", "code"] } }, 409, /That code already exists/],
    ["missing record P2025", { code: "P2025" }, 404, /not found/],
    ["payroll period trigger", new Error("Invalid `tx.attendanceRecord.update()` invocation: ERROR: HRMS_PAYROLL_PERIOD_LOCKED"), 409, /processing or completed/],
    ["attendance lock trigger", new Error("ERROR: Attendance for 2026-11 is locked"), 409, /2026-11 is locked/],
    ["punch log trigger", new Error("db error: ERROR: Raw punch logs are append-only"), 409, /cannot be changed or deleted/],
    ["compensation trigger", new Error("ERROR: Reviewed policies are immutable"), 409, /already reviewed/],
    ["contractor trigger", { code: "P2010", meta: { message: "ERROR: Invalid contractor assignment" } }, 409, /cannot be assigned/],
    ["statutory rule trigger", new Error("ERROR: Published statutory rules are immutable; publish a new version"), 409, /publish a new version/],
  ];
  for (const [label, error, status, text] of cases) {
    it(`maps ${label}`, async () => {
      const response = await handle(async () => { throw error; })(new Request("http://app.test/api/x", { method: "POST" }), undefined);
      expect(response.status).toBe(status);
      expect((await response.json()).error).toMatch(text);
    });
  }

  it("marks retryable failures for the offline queue", async () => {
    const conflict = databaseErrorResponse({ code: "P2034" })!;
    expect(conflict.headers.get("Retry-After")).toBe("1");
    expect(await conflict.json()).toMatchObject({ retryable: true });
    const busy = databaseErrorResponse({ code: "P2028" })!;
    expect(busy.headers.get("Retry-After")).toBeTruthy();
    expect(await busy.json()).toMatchObject({ retryable: true });
    // A plain conflict is a refusal, not something to retry.
    expect(await databaseErrorResponse({ code: "P2003" })!.json()).not.toHaveProperty("retryable");
  });

  it("keeps unknown errors a generic 500 without leaking them", async () => {
    for (const error of [new Error("connection string postgres://secret"), { code: "P9999", message: "secret" }, "boom", null]) {
      const response = await handle(async () => { throw error; })(new Request("http://app.test/api/x", { method: "POST" }), undefined);
      expect(response.status).toBe(500);
      expect(JSON.stringify(await response.json())).not.toContain("secret");
    }
    expect(databaseErrorResponse(new ApiError(400, "x"))).toBeNull();
  });
});

describe("idempotency keys (audit D11 / L3)", () => {
  it("stores the key against the signed-in user and replays only to that user", async () => {
    const run = vi.fn(async () => Response.json({ id: "leave-1" }, { status: 201 }));
    const endpoint = handle(run);
    expect((await endpoint(post(), undefined)).status).toBe(201);
    expect(state.rows.get(KEY)).toMatchObject({ userId: "user-a", status: 201 });

    const replay = await endpoint(post(), undefined);
    expect(replay.status).toBe(201);
    expect(replay.headers.get("Idempotent-Replay")).toBe("true");
    expect(await replay.json()).toEqual({ id: "leave-1" });
    expect(run).toHaveBeenCalledTimes(1);

    state.session = { sub: "user-b", role: "ADMIN" };
    const other = await endpoint(post(), undefined);
    expect(other.status).toBe(409);
    expect((await other.json()).error).toMatch(/already used/);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not replay once the session is gone", async () => {
    const endpoint = handle(async () => Response.json({ ok: true }));
    await endpoint(post(), undefined);
    state.session = null;
    // Signed out: the request runs normally (and the handler's own auth decides).
    const run = vi.fn(async () => Response.json({ error: "Please sign in" }, { status: 401 }));
    expect((await handle(run)(post(), undefined)).status).toBe(401);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("never stores anonymous requests", async () => {
    state.session = null;
    const run = vi.fn(async () => Response.json({ ok: true }));
    await handle(run)(post(), undefined);
    await handle(run)(post(), undefined);
    expect(run).toHaveBeenCalledTimes(2);
    expect(state.rows.size).toBe(0);
  });

  it("answers an in-progress key with 409 and Retry-After", async () => {
    state.rows.set(KEY, { key: KEY, path: "/api/leave", userId: "user-a", status: null, body: null, createdAt: new Date(Date.now() - 1000) });
    const run = vi.fn(async () => Response.json({ ok: true }));
    const response = await handle(run)(post(), undefined);
    expect(response.status).toBe(409);
    expect(response.headers.get("Retry-After")).toBe("5");
    expect(await response.json()).toMatchObject({ retryable: true });
    expect(run).not.toHaveBeenCalled();
  });

  it("re-runs a request whose key was abandoned for more than five minutes", async () => {
    state.rows.set(KEY, { key: KEY, path: "/api/leave", userId: "user-a", status: null, body: null, createdAt: new Date(Date.now() - IDEMPOTENCY_ABANDONED_MS - 1000) });
    const run = vi.fn(async () => Response.json({ id: "leave-2" }, { status: 201 }));
    const response = await handle(run)(post(), undefined);
    expect(response.status).toBe(201);
    expect(run).toHaveBeenCalledTimes(1);
    expect(state.rows.get(KEY)).toMatchObject({ status: 201, userId: "user-a" });
  });

  it("does not let another user take over an abandoned key", async () => {
    state.rows.set(KEY, { key: KEY, path: "/api/leave", userId: "user-a", status: null, body: null, createdAt: new Date(Date.now() - IDEMPOTENCY_ABANDONED_MS - 1000) });
    state.session = { sub: "user-b", role: "EMPLOYEE" };
    const run = vi.fn(async () => Response.json({ ok: true }));
    expect((await handle(run)(post(), undefined)).status).toBe(409);
    expect(run).not.toHaveBeenCalled();
  });

  it("never stores a response that carries a temporary password or token", async () => {
    const run = vi.fn(async () => Response.json({ employee: { id: "e" }, temporaryPassword: "Secret-123" }, { status: 201 }));
    await handle(run)(post(), undefined);
    expect(state.rows.has(KEY)).toBe(false);
    await handle(run)(post(), undefined);
    expect(run).toHaveBeenCalledTimes(2);
    expect(isCredentialResponse(JSON.stringify({ slip: { token: "abc" } }))).toBe(true);
    expect(isCredentialResponse(JSON.stringify([{ id: 1 }]))).toBe(false);
    expect(isCredentialResponse("not json")).toBe(false);
  });

  it("drops the key when the handler fails so the request can be retried", async () => {
    await handle(async () => { throw { code: "P2034" }; })(post(), undefined);
    expect(state.rows.has(KEY)).toBe(false);
    await handle(async () => Response.json({ error: "x" }, { status: 503 }))(post(), undefined);
    expect(state.rows.has(KEY)).toBe(false);
  });
});
