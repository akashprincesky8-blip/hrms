import { describe, expect, it, vi } from "vitest";

/**
 * Report builder, pure parts: config validation against the dataset
 * registry (whitelisted columns, filters, operators, periods, grouping), the
 * pay-field gate, CSV output (formula-injection guard) and the schedule due
 * rule. The database paths are covered by report-builder.integration.test.ts.
 */
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import {
  ATTENDANCE_MAX_DAYS, DATASET_KEYS, DATASETS, csvFileName, csvUsesPay, deniedFields, normaliseFilterValue, reportConfigSchema, reportCsv,
  resolvePeriod, selectFor, sensitiveFieldsUsed, storedConfig, whereAt, type ReportAccess, type ReportConfig,
} from "../src/lib/report-builder";
import { isDue, lastScheduledDay } from "../src/lib/jobs/scheduled-reports";

const parse = (input: unknown) => reportConfigSchema.safeParse(input);
const ok = (input: unknown) => {
  const result = parse(input);
  if (!result.success) throw new Error(JSON.stringify(result.error.issues));
  return result.data;
};
const firstError = (input: unknown) => {
  const result = parse(input);
  return result.success ? null : result.error.issues[0].message;
};
const access = (config: ReportConfig, payScope: ReportAccess["payScope"]): ReportAccess => ({ dataset: config.dataset, scope: "COMPANY", gateScope: "COMPANY", payScope });

describe("dataset registry", () => {
  it("has every dataset with unique column and filter keys and valid defaults", () => {
    expect(DATASET_KEYS).toHaveLength(10);
    for (const key of DATASET_KEYS) {
      const ds = DATASETS[key];
      expect(ds.key).toBe(key);
      const columns = ds.columns.map((c) => c.key);
      expect(new Set(columns).size, key).toBe(columns.length);
      const filters = ds.filters.map((f) => f.key);
      expect(new Set(filters).size, key).toBe(filters.length);
      for (const d of ds.defaultColumns) expect(columns, `${key}.${d}`).toContain(d);
      for (const f of ds.filters) expect(!!f.path || !!f.where, `${key}.${f.key}`).toBe(true);
      expect(ok({ dataset: key, columns: ds.defaultColumns, ...(ds.period?.required ? { period: ds.period.kind === "month" ? { kind: "month", month: "2026-01" } : { kind: "relative", preset: "last7" } } : {}) }).dataset).toBe(key);
    }
  });

  it("marks every pay, bank and statutory field as sensitive", () => {
    const PAY_KEYS = new Set([
      "baseSalary", "bankName", "bankAccount", "bankIfsc", "panNumber", "uanNumber", "pfNumber", "esiNumber",
      "grossEarnings", "otPay", "lateDeduction", "totalDeductions", "netPay", "currentCtc", "expectedCtc",
    ]);
    for (const ds of Object.values(DATASETS)) {
      for (const c of ds.columns) expect(c.sensitive === "pay", `${ds.key}.${c.key}`).toBe(PAY_KEYS.has(c.key));
      for (const f of ds.filters) expect(f.sensitive === "pay", `${ds.key}.${f.key}`).toBe(PAY_KEYS.has(f.key));
    }
    expect(DATASETS.employees.columns.filter((c) => c.sensitive).map((c) => c.key).sort())
      .toEqual(["bankAccount", "bankIfsc", "bankName", "baseSalary", "esiNumber", "panNumber", "pfNumber", "uanNumber"]);
    expect(DATASETS.payslips.columns.find((c) => c.key === "netPay")?.sensitive).toBe("pay");
    expect(DATASETS.recruitment.payPermission).toBe("recruitment.manage");
  });

  it("declares a permission for every dataset", () => {
    expect(Object.fromEntries(DATASET_KEYS.map((k) => [k, DATASETS[k].permission]))).toEqual({
      employees: "employees.view", attendance: "attendance.view", leave: "leave.approve", overtime: "overtime.approve",
      payslips: "payroll.payslips.view", separations: "separations.view", recruitment: "recruitment.view", training: "training.view",
      assets: "assets.view", visitors: "gate.security",
    });
  });
});

describe("config validation", () => {
  it("accepts a whitelisted config and fills defaults", () => {
    const config = ok({ dataset: "employees", columns: ["employeeCode", "name"] });
    expect(config).toEqual({ dataset: "employees", columns: ["employeeCode", "name"], filters: [] });
  });

  it("refuses columns, filters and keys outside the whitelist", () => {
    expect(firstError({ dataset: "employees", columns: ["passwordHash"] })).toMatch(/Unknown column "passwordHash"/);
    expect(firstError({ dataset: "employees", columns: ["user.passwordHash"] })).toMatch(/Unknown column/);
    expect(firstError({ dataset: "employees", columns: ["name", "name"] })).toMatch(/twice/);
    expect(firstError({ dataset: "employees", columns: [] })).toMatch(/at least one column/);
    expect(firstError({ dataset: "users", columns: ["email"] })).not.toBeNull();
    expect(firstError({ dataset: "employees", columns: ["name"], filters: [{ field: "user.passwordHash", op: "eq", value: "x" }] })).toMatch(/Unknown filter/);
    expect(firstError({ dataset: "employees", columns: ["name"], where: { id: "x" } })).not.toBeNull();
    expect(firstError({ dataset: "employees", columns: ["name"], filters: [{ field: "status", op: "eq", value: "ACTIVE", raw: "1=1" }] })).not.toBeNull();
  });

  it("checks operators and values against the field type", () => {
    const f = (filter: unknown) => firstError({ dataset: "employees", columns: ["name"], filters: [filter] });
    expect(f({ field: "status", op: "contains", value: "ACT" })).toMatch(/cannot use "contains"/);
    expect(f({ field: "status", op: "eq", value: "DELETED" })).toMatch(/not allowed/);
    expect(f({ field: "status", op: "in", value: ["ACTIVE", "EXITED"] })).toBeNull();
    expect(f({ field: "status", op: "in", value: [] })).toMatch(/1 to 50/);
    expect(f({ field: "dateOfJoining", op: "gte", value: "2026-02-30" })).toMatch(/YYYY-MM-DD/);
    expect(f({ field: "dateOfJoining", op: "between", value: ["2026-03-01", "2026-01-01"] })).toMatch(/after the to date/);
    expect(f({ field: "dateOfJoining", op: "between", value: ["2026-01-01", "2026-03-01"] })).toBeNull();
    expect(f({ field: "baseSalary", op: "gte", value: "abc" })).toMatch(/must be a number/);
    expect(f({ field: "baseSalary", op: "gte", value: "25000" })).toBeNull();
    expect(f({ field: "department", op: "contains", value: "x".repeat(201) })).toMatch(/not allowed/);
    expect(normaliseFilterValue(DATASETS.employees.filters.find((x) => x.key === "department")!, "in", [" Ops ", "Ops"])).toEqual({ ok: true, value: ["Ops"] });
    expect(normaliseFilterValue(DATASETS.attendance.filters.find((x) => x.key === "isRegularized")!, "eq", "true")).toMatchObject({ ok: false });
  });

  it("requires the attendance date range and caps it at 93 days", () => {
    expect(ATTENDANCE_MAX_DAYS).toBe(93);
    expect(firstError({ dataset: "attendance", columns: ["date"] })).toMatch(/Attendance date is required/);
    expect(firstError({ dataset: "attendance", columns: ["date"], period: { kind: "dates", from: "2026-01-01", to: "2026-04-03" } })).toBeNull(); // 93 days
    expect(firstError({ dataset: "attendance", columns: ["date"], period: { kind: "dates", from: "2026-01-01", to: "2026-04-04" } })).toMatch(/at most 93 days/);
    expect(firstError({ dataset: "attendance", columns: ["date"], period: { kind: "dates", from: "2026-02-01", to: "2026-01-01" } })).toMatch(/after the to date/);
    expect(firstError({ dataset: "attendance", columns: ["date"], period: { kind: "relative", preset: "last30" } })).toBeNull();
  });

  it("requires a month for payslips and refuses periods where there are none", () => {
    expect(firstError({ dataset: "payslips", columns: ["employeeCode"] })).toMatch(/Payroll month is required/);
    expect(firstError({ dataset: "payslips", columns: ["employeeCode"], period: { kind: "relative", preset: "last7" } })).toMatch(/needs a payroll month/);
    expect(firstError({ dataset: "payslips", columns: ["employeeCode"], period: { kind: "month", month: "2026-13" } })).not.toBeNull();
    expect(firstError({ dataset: "payslips", columns: ["employeeCode"], period: { kind: "month", month: "previous" } })).toBeNull();
    expect(firstError({ dataset: "employees", columns: ["name"], period: { kind: "relative", preset: "today" } })).toMatch(/has no date period/);
  });

  it("validates grouping, aggregates and sorting", () => {
    const g = (groupBy: unknown, sort?: unknown) => firstError({ dataset: "attendance", period: { kind: "relative", preset: "today" }, groupBy, ...(sort ? { sort } : {}) });
    expect(g({ fields: ["department", "status"], aggregates: [{ fn: "count" }, { fn: "sum", column: "otMinutes" }, { fn: "avg", column: "lateMinutes" }] }, { column: "sum_otMinutes", dir: "desc" })).toBeNull();
    expect(g({ fields: ["otMinutes"], aggregates: [{ fn: "count" }] })).toMatch(/cannot be grouped/);
    expect(g({ fields: ["status"], aggregates: [{ fn: "sum", column: "status" }] })).toMatch(/needs a number column/);
    expect(g({ fields: ["status"], aggregates: [{ fn: "count", column: "otMinutes" }] })).toMatch(/does not take a column/);
    expect(g({ fields: ["status"], aggregates: [{ fn: "max", column: "otMinutes" }] })).not.toBeNull();
    expect(g({ fields: ["status"], aggregates: [{ fn: "count" }] }, { column: "employeeName" })).toMatch(/not in the report/);
    expect(firstError({ dataset: "employees", columns: ["name"], sort: { column: "email" } })).toMatch(/not in the report/);
  });

  it("re-reads stored configs and rejects ones the registry no longer accepts", () => {
    expect(storedConfig("employees", { columns: ["name"], filters: [] })).toMatchObject({ dataset: "employees", columns: ["name"] });
    expect(storedConfig("employees", { columns: ["dropped"] })).toBeNull();
    expect(storedConfig("nope", { columns: ["name"] })).toBeNull();
    expect(storedConfig("employees", null)).toBeNull();
    // The dataset column wins over a dataset inside the JSON.
    expect(storedConfig("employees", { dataset: "payslips", columns: ["name"] })?.dataset).toBe("employees");
  });
});

describe("pay fields", () => {
  it("lists sensitive columns, filters and aggregate inputs, and denies them without pay permission", () => {
    const plain = ok({ dataset: "employees", columns: ["name", "department"] });
    expect(sensitiveFieldsUsed(plain)).toEqual([]);
    expect(deniedFields(plain, access(plain, "NONE"))).toEqual([]);
    const column = ok({ dataset: "employees", columns: ["name", "bankAccount", "panNumber"] });
    expect(deniedFields(column, access(column, "NONE"))).toEqual(["Bank account", "PAN"]);
    expect(deniedFields(column, access(column, "PLANT"))).toEqual([]);
    const filter = ok({ dataset: "employees", columns: ["name"], filters: [{ field: "baseSalary", op: "gte", value: 50000 }] });
    expect(deniedFields(filter, access(filter, "NONE"))).toEqual(["Monthly gross"]);
    const aggregate = ok({ dataset: "payslips", period: { kind: "month", month: "current" }, groupBy: { fields: ["department"], aggregates: [{ fn: "sum", column: "netPay" }] } });
    expect(deniedFields(aggregate, access(aggregate, "NONE"))).toEqual(["Net pay"]);
    const group = ok({ dataset: "payslips", period: { kind: "month", month: "current" }, groupBy: { fields: ["bankIfsc"], aggregates: [{ fn: "count" }] } });
    expect(deniedFields(group, access(group, "NONE"))).toEqual(["IFSC"]);
  });

  it("recognises pay columns in stored CSV headers", () => {
    expect(csvUsesPay('"Employee code","Net pay"\r\n"E1","100"')).toBe(true);
    expect(csvUsesPay('"Department","Sum of Monthly gross"')).toBe(true);
    expect(csvUsesPay('"Employee code","Name","Department"\r\n"E1","=x",""')).toBe(false);
    expect(csvUsesPay("")).toBe(false);
  });
});

describe("CSV", () => {
  const columns = [
    { key: "name", label: "Name", type: "string" as const },
    { key: "amount", label: "Net pay", type: "money" as const },
    { key: "active", label: "Active", type: "boolean" as const },
  ];

  it("neutralises formula cells and quotes text, but keeps numbers numeric", () => {
    const csv = reportCsv({
      columns,
      rows: [
        { name: "=HYPERLINK(\"http://x\")", amount: -125.5, active: true },
        { name: "+91 98", amount: 0, active: false },
        { name: "-2+3", amount: null, active: null },
        { name: "@SUM(A1)", amount: 10, active: true },
        { name: "\tcmd", amount: 1, active: true },
        { name: 'Asha "A" Rao', amount: 2, active: true },
      ],
    });
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe('"Name","Net pay","Active"');
    expect(lines[1]).toBe('"\'=HYPERLINK(""http://x"")",-125.5,"Yes"');
    expect(lines[2]).toBe('"\'+91 98",0,"No"');
    expect(lines[3]).toBe('"\'-2+3","",""');
    expect(lines[4]).toBe('"\'@SUM(A1)",10,"Yes"');
    expect(lines[5]).toBe('"\'\tcmd",1,"Yes"');
    expect(lines[6]).toBe('"Asha ""A"" Rao",2,"Yes"');
    expect(csv.startsWith("\uFEFF")).toBe(false);
  });

  it("makes safe file names", () => {
    expect(csvFileName("../../etc/passwd")).toBe("..-..-etc-passwd.csv");
    expect(csvFileName('Pay "May" / Plant A', "2026-05-01")).toBe("Pay-May-Plant-A-2026-05-01.csv");
    expect(csvFileName("")).toBe("report.csv");
  });
});

describe("query building", () => {
  it("selects only static paths and nests filters under relations", () => {
    expect(selectFor(["employeeCode", "employee.department.name", "employee.firstName"])).toEqual({
      id: true, employeeCode: true, employee: { select: { department: { select: { name: true } }, firstName: true } },
    });
    expect(whereAt("employee.location.name", { equals: "A" })).toEqual({ employee: { is: { location: { is: { name: { equals: "A" } } } } } });
  });

  it("resolves periods on the company calendar", () => {
    const tz = "Asia/Kolkata";
    expect(resolvePeriod({ kind: "relative", preset: "last7" }, "2026-03-10", tz)).toMatchObject({ from: "2026-03-04", to: "2026-03-10" });
    expect(resolvePeriod({ kind: "relative", preset: "yesterday" }, "2026-03-01", tz)).toMatchObject({ from: "2026-02-28", to: "2026-02-28" });
    expect(resolvePeriod({ kind: "relative", preset: "lastMonth" }, "2026-01-15", tz)).toMatchObject({ from: "2025-12-01", to: "2025-12-31", month: "2025-12" });
    expect(resolvePeriod({ kind: "relative", preset: "thisMonth" }, "2026-02-10", tz)).toMatchObject({ from: "2026-02-01", to: "2026-02-10" });
    expect(resolvePeriod({ kind: "month", month: "previous" }, "2026-03-31", tz)).toMatchObject({ from: "2026-02-01", to: "2026-02-28", month: "2026-02" });
    const day = resolvePeriod({ kind: "dates", from: "2026-05-01", to: "2026-05-01" }, "2026-06-01", tz);
    // Midnight in India is 18:30 UTC the day before.
    expect(day.startInstant.toISOString()).toBe("2026-04-30T18:30:00.000Z");
    expect(day.endInstant.toISOString()).toBe("2026-05-01T18:30:00.000Z");
  });
});

describe("schedule due rule", () => {
  it("finds the latest scheduled day", () => {
    // 2026-12-24 is a Thursday.
    expect(lastScheduledDay({ frequency: "DAILY", scheduleDay: null }, "2026-12-24")).toBe("2026-12-24");
    expect(lastScheduledDay({ frequency: "WEEKLY", scheduleDay: 4 }, "2026-12-24")).toBe("2026-12-24");
    expect(lastScheduledDay({ frequency: "WEEKLY", scheduleDay: 1 }, "2026-12-24")).toBe("2026-12-21");
    expect(lastScheduledDay({ frequency: "WEEKLY", scheduleDay: 5 }, "2026-12-24")).toBe("2026-12-18");
    expect(lastScheduledDay({ frequency: "MONTHLY", scheduleDay: 24 }, "2026-12-24")).toBe("2026-12-24");
    expect(lastScheduledDay({ frequency: "MONTHLY", scheduleDay: 28 }, "2026-12-24")).toBe("2026-11-28");
    expect(lastScheduledDay({ frequency: "MONTHLY", scheduleDay: 5 }, "2026-01-03")).toBe("2025-12-05");
    expect(lastScheduledDay({ frequency: "NONE", scheduleDay: null }, "2026-12-24")).toBeNull();
    expect(lastScheduledDay({ frequency: "WEEKLY", scheduleDay: null }, "2026-12-24")).toBeNull();
  });

  it("runs once per scheduled day, catches up a missed one once, and never before creation", () => {
    const daily = { frequency: "DAILY" as const, scheduleDay: null };
    expect(isDue(daily, "2026-12-24", "2026-12-24", null)).toBe(true);
    expect(isDue(daily, "2026-12-24", "2026-12-01", "2026-12-24")).toBe(false);
    expect(isDue(daily, "2026-12-25", "2026-12-01", "2026-12-24")).toBe(true);
    const monday = { frequency: "WEEKLY" as const, scheduleDay: 1 };
    expect(isDue(monday, "2026-12-24", "2026-12-23", null)).toBe(false); // created after Monday
    expect(isDue(monday, "2026-12-28", "2026-12-23", null)).toBe(true);
    expect(isDue(monday, "2026-12-24", "2026-12-01", "2026-12-14")).toBe(true); // missed the 21st: caught up
    expect(isDue(monday, "2026-12-25", "2026-12-01", "2026-12-24")).toBe(false); // ...once
    const monthly = { frequency: "MONTHLY" as const, scheduleDay: 1 };
    expect(isDue(monthly, "2026-12-01", "2026-11-15", "2026-11-15")).toBe(true);
    expect(isDue(monthly, "2026-12-02", "2026-11-15", "2026-12-01")).toBe(false);
  });
});
