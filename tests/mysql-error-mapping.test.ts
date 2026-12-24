import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { databaseErrorResponse } from "../src/lib/api";
import { isRetryableTxError, mysqlErrorNumber } from "../src/lib/errors";
import { withTxRetry } from "../src/lib/tx-retry";

/*
 * Error objects shaped exactly as Prisma 6 (MySQL connector) produced them
 * against MySQL 8.0 with the guard migration (captured with a probe script):
 * - model queries Prisma classifies: PrismaClientKnownRequestError P2002 /
 *   P2003 / P2034 with meta;
 * - model queries it does not classify (SIGNAL from a trigger, CHECK, lock
 *   wait timeout): PrismaClientUnknownRequestError, MySQL code only in the text;
 * - raw queries: PrismaClientKnownRequestError P2010, meta { code, message }.
 */
const clientVersion = "6.19.3";
const known = (code: string, message: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion, meta });
const unknown = (errno: number, text: string, state: string) =>
  new Prisma.PrismaClientUnknownRequestError(
    `\nInvalid \`tx.attendanceRecord.create()\` invocation:\n\n\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(Server(MysqlError { code: ${errno}, message: "${text}", state: "${state}" })), transient: false })`,
    { clientVersion },
  );
const raw = (errno: number, text: string) =>
  known("P2010", `\nInvalid \`prisma.$executeRaw()\` invocation:\n\n\nRaw query failed. Code: \`${errno}\`. Message: \`${text}\``, { code: String(errno), message: text });
/** mysql2 driver error (scripts / test harness). */
const driver = (errno: number, text: string) => Object.assign(new Error(text), { errno, code: "ER_X", sqlState: "45000", sqlMessage: text });

async function mapped(error: unknown) {
  const response = databaseErrorResponse(error);
  expect(response, "error should be mapped").not.toBeNull();
  return { status: response!.status, body: await response!.json(), retryAfter: response!.headers.get("Retry-After") };
}

describe("MySQL trigger errors (SIGNAL 45000 / errno 1644)", () => {
  const triggers: [text: string, status: number, shown: RegExp][] = [
    ["HRMS_PAYROLL_PERIOD_LOCKED", 409, /processing or completed/],
    ["Attendance for 2026-11 is locked", 409, /Attendance for 2026-11 is locked\. Ask HR/],
    ["Raw punch logs are append-only", 409, /cannot be changed or deleted/],
    ["Raw punch logs cannot be deleted", 409, /cannot be changed or deleted/],
    ["Reviewed policies are immutable", 409, /already reviewed/],
    ["Reject policy instead of deleting", 409, /instead of deleting/],
    ["Invalid contractor assignment", 409, /cannot be assigned to this contractor/],
    ["Published statutory rules are immutable; publish a new version", 409, /publish a new version/],
    ["Published statutory rules cannot be deleted", 409, /cannot be deleted/],
    ["A retired statutory rule cannot be reopened", 409, /cannot be reopened/],
  ];
  for (const [text, status, shown] of triggers) {
    it(`maps "${text}" from a model query, a raw query and the driver`, async () => {
      for (const error of [unknown(1644, text, "45000"), raw(1644, text), driver(1644, text)]) {
        const result = await mapped(error);
        expect(result.status).toBe(status);
        expect(result.body.error).toMatch(shown);
      }
    });
  }

  it("reads the MySQL error number from every shape", () => {
    expect(mysqlErrorNumber(unknown(1644, "HRMS_PAYROLL_PERIOD_LOCKED", "45000"))).toBe(1644);
    expect(mysqlErrorNumber(raw(1213, "Deadlock found when trying to get lock; try restarting transaction"))).toBe(1213);
    expect(mysqlErrorNumber(driver(1205, "Lock wait timeout exceeded"))).toBe(1205);
    expect(mysqlErrorNumber(known("P2002", "Unique constraint failed", { target: "X_key" }))).toBeUndefined();
    expect(mysqlErrorNumber(new Error("plain"))).toBeUndefined();
    expect(mysqlErrorNumber(null)).toBeUndefined();
  });

  it("matches the server text, not the source code frame Prisma prints around the call", async () => {
    const frame = new Prisma.PrismaClientUnknownRequestError(
      "\nInvalid `prisma.contractorWorker.create()` invocation in route.ts:41\n\n  40 // refuse 'Invalid contractor assignment' early\n→ 41 await db.contractorWorker.create(\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(Server(MysqlError { code: 3819, message: \"Check constraint 'roster_month' is violated.\", state: \"HY000\" })), transient: false })",
      { clientVersion },
    );
    expect((await mapped(frame)).status).toBe(400);
    const dup = known("P2002", "Invalid `db.payrollRun.create()` invocation:\n  // HRMS_PAYROLL_PERIOD_LOCKED handled elsewhere\nUnique constraint failed on the constraint: `PayrollRun_companyId_month_key`", { modelName: "PayrollRun", target: "PayrollRun_companyId_month_key" });
    expect((await mapped(dup)).body.error).toBe("That month already exists");
  });

  it("leaves an unknown SIGNAL text a generic 500 (never echoed)", async () => {
    expect(databaseErrorResponse(unknown(1644, "some internal text", "45000"))).toBeNull();
  });
});

describe("MySQL duplicate keys (1062 / P2002)", () => {
  it("names the fields of a Prisma-named unique index from a model query", async () => {
    const error = known("P2002", "Unique constraint failed on the constraint: `Employee_companyId_employeeCode_key`", { modelName: "Employee", target: "Employee_companyId_employeeCode_key" });
    expect((await mapped(error)).body.error).toBe("That employeeCode already exists");
    expect((await mapped(error)).status).toBe(409);
  });

  it("names the fields from a raw query's server text", async () => {
    const error = raw(1062, "Duplicate entry 'cmy1edier0000vge006msgnvi-E1' for key 'employee.Employee_companyId_employeeCode_key'");
    expect((await mapped(error)).body.error).toBe("That employeeCode already exists");
  });

  it("knows the columns of the functional unique indexes (PostgreSQL partial indexes)", async () => {
    expect((await mapped(known("P2002", "Unique constraint failed on the constraint: `late_pending_day`", { modelName: "LateAdjustment", target: "late_pending_day" }))).body.error)
      .toBe("That employeeId / date already exists");
    expect((await mapped(raw(1062, "Duplicate entry 'nightly-' for key 'scheduledjobrun.ScheduledJobRun_one_running'"))).body.error)
      .toBe("That job already exists");
  });

  it("still accepts an array target and an unparseable name", async () => {
    expect((await mapped(known("P2002", "x", { target: ["companyId", "code"] }))).body.error).toBe("That code already exists");
    expect((await mapped(known("P2002", "x", { target: "weird" }))).body.error).toBe("That value already exists");
  });
});

describe("MySQL foreign keys, checks, lengths and contention", () => {
  it("maps foreign key failures (P2003, 1451, 1452) to 409 'still in use'", async () => {
    const cases = [
      known("P2003", "Foreign key constraint violated on the fields: (`employeeId`)", { modelName: "AttendanceRecord", constraint: ["employeeId"] }),
      raw(1451, "Cannot delete or update a parent row: a foreign key constraint fails (`hrms`.`AttendanceRecord`, CONSTRAINT `AttendanceRecord_employeeId_fkey` ...)"),
      raw(1452, "Cannot add or update a child row: a foreign key constraint fails (`hrms`.`AttendanceRecord`, CONSTRAINT `AttendanceRecord_employeeId_fkey` ...)"),
      unknown(1451, "Cannot delete or update a parent row: a foreign key constraint fails", "23000"),
    ];
    for (const error of cases) {
      const result = await mapped(error);
      expect(result.status).toBe(409);
      expect(result.body.error).toMatch(/still in use/);
      expect(result.body).not.toHaveProperty("retryable");
    }
  });

  it("maps native and trigger-emulated CHECK violations (3819) to 400", async () => {
    for (const error of [
      unknown(3819, "Check constraint 'CashEntry_amount_check' is violated.", "HY000"),
      raw(3819, "Check constraint 'roster_month' is violated."),
      known("P2004", "A constraint failed on the database"),
    ]) {
      const result = await mapped(error);
      expect(result.status).toBe(400);
      expect(result.body.error).toMatch(/not allowed/);
    }
  });

  it("maps a too-long value (P2000 / 1406) to 400", async () => {
    for (const error of [known("P2000", "The provided value for the column is too long for the column's type. Column: name"), raw(1406, "Data too long for column 'name' at row 1")]) {
      const result = await mapped(error);
      expect(result.status).toBe(400);
      expect(result.body.error).toMatch(/too long/);
    }
  });

  it("maps deadlocks (P2034, 1213) to a retryable 409 and lock wait timeouts (1205) to a retryable 503", async () => {
    for (const error of [known("P2034", "Transaction failed due to a write conflict or a deadlock. Please retry your transaction", { modelName: "Company" }), raw(1213, "Deadlock found when trying to get lock; try restarting transaction")]) {
      const result = await mapped(error);
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ retryable: true });
      expect(result.retryAfter).toBe("1");
    }
    for (const error of [unknown(1205, "Lock wait timeout exceeded; try restarting transaction", "HY000"), raw(1205, "Lock wait timeout exceeded; try restarting transaction")]) {
      const result = await mapped(error);
      expect(result.status).toBe(503);
      expect(result.body).toMatchObject({ retryable: true });
    }
  });

  it("does not map unrelated errors", () => {
    expect(databaseErrorResponse(raw(1146, "Table 'hrms.Nope' doesn't exist"))).toBeNull();
    expect(databaseErrorResponse(new Error("connection refused"))).toBeNull();
  });
});

describe("withTxRetry on MySQL", () => {
  const retryable = [
    known("P2034", "Transaction failed due to a write conflict or a deadlock. Please retry your transaction"),
    raw(1213, "Deadlock found when trying to get lock; try restarting transaction"),
    raw(1205, "Lock wait timeout exceeded; try restarting transaction"),
    unknown(1205, "Lock wait timeout exceeded; try restarting transaction", "HY000"),
    unknown(1213, "Deadlock found when trying to get lock; try restarting transaction", "40001"),
  ];

  it("classifies deadlocks and lock wait timeouts as retryable, nothing else", () => {
    for (const error of retryable) expect(isRetryableTxError(error)).toBe(true);
    for (const error of [raw(1062, "Duplicate entry"), unknown(1644, "HRMS_PAYROLL_PERIOD_LOCKED", "45000"), known("P2002", "x"), new Error("x"), null]) {
      expect(isRetryableTxError(error)).toBe(false);
    }
  });

  it("re-runs the transaction after each retryable shape", async () => {
    for (const error of retryable) {
      let calls = 0;
      const result = await withTxRetry(async () => {
        calls++;
        if (calls === 1) throw error;
        return "ok";
      });
      expect(result).toBe("ok");
      expect(calls).toBe(2);
    }
  });

  it("gives up after the attempts and never retries a guard refusal", async () => {
    let calls = 0;
    await expect(withTxRetry(async () => { calls++; throw raw(1213, "Deadlock"); }, 3)).rejects.toMatchObject({ code: "P2010" });
    expect(calls).toBe(3);
    calls = 0;
    await expect(withTxRetry(async () => { calls++; throw unknown(1644, "HRMS_PAYROLL_PERIOD_LOCKED", "45000"); })).rejects.toBeInstanceOf(Prisma.PrismaClientUnknownRequestError);
    expect(calls).toBe(1);
  });
});
