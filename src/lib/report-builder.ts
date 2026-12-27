import { z } from "zod";
import type {
  AttendanceSource, AttendanceStatus, EmployeeStatus, EmploymentType, GatePassStatus, Gender, LeaveRequestStatus, OvertimeStatus, OvertimeType,
  PayrollStatus, PermissionScope, Prisma, Role, SeparationStage, SeparationType,
} from "@prisma/client";
import { db } from "./db";
import { writeAudit } from "./audit";
import { ApiError } from "./errors";
import { logError } from "./logger";
import { getCompanySettings } from "./attendance";
import { escapeCsvCell } from "./client";
import { deskAccess } from "./gate";
import { permissionScope, scopeAtLeast, type Permission } from "./permissions";
import { scopedEmployeeWhere } from "./plant-scope";
import { applicationWhere, recruitViewer, STAGES } from "./recruitment";
import { addCalendarDays, DATE_ONLY_RE, MONTH_RE, minutesInTimeZone, parseDateOnly, todayISO, zonedDateTimeToUtc } from "./utils";

/**
 * SavedReport.sharedRoles / recipientIds are JSON arrays of strings (MySQL has
 * no scalar lists). Anything else stored there reads as an empty list.
 */
export function jsonStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/**
 * Report builder: a registry of datasets a user may report on, and the engine
 * that turns a saved or ad-hoc configuration into rows or CSV.
 *
 * Security model (the main requirement — a report never shows more than the
 * person running it may see):
 *
 *  - Every dataset names the permission it needs (and a minimum scope). Rows
 *    are narrowed by that permission's scope AND by the scope of the report
 *    permission the run goes through (reports.build for ad-hoc runs,
 *    reports.view for saved and scheduled ones): the intersection, never the
 *    union (see `scopedEmployeeWhere` in plant-scope.ts).
 *  - Pay, bank and statutory columns are `sensitive: "pay"`: selectable,
 *    filterable and aggregatable only with the dataset's pay permission
 *    (employees.pay.view unless the dataset says otherwise). When they are
 *    used, rows are narrowed by the pay permission's scope as well.
 *  - Columns and filters are whitelisted here with static Prisma paths. User
 *    input only ever picks a key from this file; it never becomes a field
 *    name, and no raw SQL is used.
 *  - Saved reports run with the RUNNER's permissions; scheduled reports with
 *    each RECIPIENT's (src/lib/jobs/scheduled-reports.ts).
 *  - At most ROW_CAP source rows are read; results say `truncated`.
 */

export const ROW_CAP = 10_000;
export const MAX_COLUMNS = 40;
export const MAX_FILTERS = 20;
/** Attendance is the high-volume dataset: one row per employee per day. */
export const ATTENDANCE_MAX_DAYS = 93;

export type ColumnType = "string" | "number" | "date" | "money" | "boolean";
export type FilterType = "string" | "enum" | "number" | "date" | "boolean";
export type FilterOp = "eq" | "in" | "gte" | "lte" | "contains" | "between";
export type Value = string | number | boolean | null;
export type ReportSession = { sub: string; role: Role; companyId: string; employeeId?: string | null };
export type ReportGate = "reports.build" | "reports.view";
export type ReportClient = Prisma.TransactionClient;

type Row = Record<string, unknown>;
type Where = Record<string, unknown>;
type RefKind = "location" | "employee" | "program";
interface Ctx { tz: string; today: string }

const FILTER_OPS: Record<FilterType, FilterOp[]> = {
  string: ["eq", "in", "contains"],
  enum: ["eq", "in"],
  number: ["eq", "gte", "lte"],
  date: ["eq", "gte", "lte", "between"],
  boolean: ["eq"],
};
const OPS = ["eq", "in", "gte", "lte", "contains", "between"] as const satisfies readonly FilterOp[];

export interface ColumnDef {
  key: string;
  label: string;
  type: ColumnType;
  sensitive?: "pay";
  /** Static Prisma select paths this column reads (never built from input). */
  paths: string[];
  /** Custom value; default: the first path's value formatted for `type`. */
  get?: (row: Row, ctx: Ctx) => Value;
  /** A DateTime instant (not a calendar @db.Date): shown as the company-timezone date. */
  instant?: boolean;
  /** The path holds an id that is resolved to a display name after the read. */
  ref?: RefKind;
}

export interface FilterDef {
  key: string;
  label: string;
  type: FilterType;
  sensitive?: "pay";
  options?: readonly string[];
  /** Static Prisma path of the field (relations use `is`). */
  path?: string;
  instant?: boolean;
  /** Custom condition (boolean flags over nullable columns). */
  where?: (op: FilterOp, value: NormalValue) => Where;
}

interface ResolvedPeriod { from: string; to: string; month?: string; fromDate: Date; toDate: Date; startInstant: Date; endInstant: Date }

interface PeriodDef {
  kind: "range" | "month";
  required: boolean;
  label: string;
  maxDays?: number;
  where: (period: ResolvedPeriod) => Where;
}

type ScopeKind = "employee" | "self" | "recruitment" | "gate";

export interface DatasetDef {
  key: DatasetKey;
  label: string;
  description: string;
  permission: Permission;
  minScope: PermissionScope;
  /** Permission that unlocks `sensitive: "pay"` columns; default employees.pay.view. */
  payPermission?: Permission;
  /** How rows are narrowed: through an employee relation, the employee row itself, or module rules. */
  scoping: ScopeKind;
  period?: PeriodDef;
  columns: ColumnDef[];
  filters: FilterDef[];
  defaultColumns: string[];
  base: (companyId: string) => Where;
  orderBy: Record<string, unknown>[];
  find: (client: ReportClient, args: { where: Where; select: Where; orderBy: Record<string, unknown>[]; take: number }) => Promise<Row[]>;
}

// ---------- Helpers for the registry ----------

const col = (key: string, label: string, type: ColumnType, path: string, extra: Partial<ColumnDef> = {}): ColumnDef => ({ key, label, type, paths: [path], ...extra });
const pay = (key: string, label: string, type: ColumnType, path: string): ColumnDef => col(key, label, type, path, { sensitive: "pay" });
const flt = (key: string, label: string, type: FilterType, path: string, extra: Partial<FilterDef> = {}): FilterDef => ({ key, label, type, path, ...extra });
const enumFlt = (key: string, label: string, path: string, options: readonly string[]): FilterDef => flt(key, label, "enum", path, { options });
const fullName = (first: string, last: string) => (row: Row): Value => {
  const name = [at(row, first), at(row, last)].filter((part) => part != null && part !== "").join(" ").trim();
  return name || null;
};
const nameCol = (key: string, label: string, prefix: string): ColumnDef =>
  ({ key, label, type: "string", paths: [`${prefix}firstName`, `${prefix}lastName`], get: fullName(`${prefix}firstName`, `${prefix}lastName`) });
const timeOf = (path: string) => (row: Row, ctx: Ctx): Value => {
  const value = at(row, path);
  if (!(value instanceof Date)) return null;
  const minutes = minutesInTimeZone(value, ctx.tz);
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
};
const dateTimeOf = (path: string) => (row: Row, ctx: Ctx): Value => {
  const value = at(row, path);
  return value instanceof Date ? `${todayISO(value, ctx.tz)} ${timeOf(path)(row, ctx)}` : null;
};
const isSet = (path: string) => (row: Row): Value => at(row, path) != null;
const nullFlag = (field: string, setMeansTrue: boolean) => (_op: FilterOp, value: NormalValue): Where =>
  ({ [field]: (value === true) === setMeansTrue ? { not: null } : null });

/** Employee columns shared by every dataset joined to an employee (`prefix` = "employee."). */
function personColumns(prefix: string): ColumnDef[] {
  return [
    col("employeeCode", "Employee code", "string", `${prefix}employeeCode`),
    nameCol("employeeName", "Employee name", prefix),
    col("department", "Department", "string", `${prefix}department.name`),
    col("designation", "Designation", "string", `${prefix}designation.title`),
    col("plant", "Plant", "string", `${prefix}location.name`),
  ];
}
function personFilters(prefix: string): FilterDef[] {
  return [
    flt("employeeCode", "Employee code", "string", `${prefix}employeeCode`),
    flt("department", "Department", "string", `${prefix}department.name`),
    flt("designation", "Designation", "string", `${prefix}designation.title`),
    flt("plant", "Plant", "string", `${prefix}location.name`),
  ];
}

const dateRange = (field: string, instant = false) => (p: ResolvedPeriod): Where =>
  ({ [field]: instant ? { gte: p.startInstant, lt: p.endInstant } : { gte: p.fromDate, lte: p.toDate } });

// Enum values, checked against the Prisma enums at compile time.
const EMPLOYMENT_TYPES = ["PERMANENT", "CONTRACT", "INTERN", "TRAINEE"] as const satisfies readonly EmploymentType[];
const EMPLOYEE_STATUSES = ["ACTIVE", "ON_LEAVE", "SUSPENDED", "EXITED"] as const satisfies readonly EmployeeStatus[];
const GENDERS = ["MALE", "FEMALE", "OTHER"] as const satisfies readonly Gender[];
const ATTENDANCE_STATUSES = ["PRESENT", "LATE", "HALF_DAY", "ABSENT", "ON_LEAVE", "WEEK_OFF", "HOLIDAY"] as const satisfies readonly AttendanceStatus[];
const ATTENDANCE_SOURCES = ["PWA", "WEB", "MOBILE_APP", "BIOMETRIC", "MANUAL", "FACE_KIOSK"] as const satisfies readonly AttendanceSource[];
const LEAVE_STATUSES = ["PENDING", "APPROVED", "REJECTED", "CANCELLED"] as const satisfies readonly LeaveRequestStatus[];
const OT_TYPES = ["WEEKDAY", "WEEK_OFF", "HOLIDAY", "NIGHT"] as const satisfies readonly OvertimeType[];
const OT_STATUSES = ["AUTO_DRAFT", "PENDING", "APPROVED", "REJECTED", "PAID"] as const satisfies readonly OvertimeStatus[];
const PAYROLL_STATUSES = ["DRAFT", "PROCESSING", "COMPLETED", "LOCKED", "FAILED"] as const satisfies readonly PayrollStatus[];
const SEPARATION_TYPES = ["RESIGNATION", "TERMINATION", "RETIREMENT", "ABSCONDING", "END_OF_CONTRACT", "DEATH", "MUTUAL"] as const satisfies readonly SeparationType[];
const SEPARATION_STAGES = ["REQUESTED", "NOTICE", "RELIEVED", "CLOSED", "WITHDRAWN"] as const satisfies readonly SeparationStage[];
const GATE_STATUSES = ["PENDING", "APPROVED", "REJECTED", "CHECKED_IN", "CHECKED_OUT", "CANCELLED", "EXPIRED"] as const satisfies readonly GatePassStatus[];
const ASSET_STATUSES = ["IN_STOCK", "ASSIGNED", "IN_REPAIR", "LOST", "DISPOSED"] as const;

const rows = (promise: Promise<unknown>) => promise as Promise<Row[]>;

// ---------- Dataset registry ----------

export const DATASET_KEYS = ["employees", "attendance", "leave", "overtime", "payslips", "separations", "recruitment", "training", "assets", "visitors"] as const;
export type DatasetKey = (typeof DATASET_KEYS)[number];

const P = "employee.";

const DATASET_LIST: DatasetDef[] = [
  {
    key: "employees", label: "Employees", description: "Employee master: one row per employee",
    permission: "employees.view", minScope: "OWN", scoping: "self",
    columns: [
      col("employeeCode", "Employee code", "string", "employeeCode"),
      nameCol("name", "Name", ""),
      col("firstName", "First name", "string", "firstName"),
      col("lastName", "Last name", "string", "lastName"),
      col("email", "Email", "string", "email"),
      col("phone", "Phone", "string", "phone"),
      col("gender", "Gender", "string", "gender"),
      col("dateOfBirth", "Date of birth", "date", "dateOfBirth"),
      col("dateOfJoining", "Date of joining", "date", "dateOfJoining"),
      col("dateOfLeaving", "Date of leaving", "date", "dateOfLeaving"),
      col("department", "Department", "string", "department.name"),
      col("designation", "Designation", "string", "designation.title"),
      col("plant", "Plant", "string", "location.name"),
      nameCol("manager", "Manager", "manager."),
      col("employmentType", "Employment type", "string", "employmentType"),
      col("status", "Status", "string", "status"),
      col("probationEndsOn", "Probation ends", "date", "probationEndsOn"),
      col("confirmedOn", "Confirmed on", "date", "confirmedOn"),
      col("noticePeriodDays", "Notice period (days)", "number", "noticePeriodDays"),
      pay("baseSalary", "Monthly gross", "money", "baseSalary"),
      pay("bankName", "Bank", "string", "bankName"),
      pay("bankAccount", "Bank account", "string", "bankAccount"),
      pay("bankIfsc", "IFSC", "string", "bankIfsc"),
      pay("panNumber", "PAN", "string", "panNumber"),
      pay("uanNumber", "UAN", "string", "uanNumber"),
      pay("pfNumber", "PF number", "string", "pfNumber"),
      pay("esiNumber", "ESI number", "string", "esiNumber"),
    ],
    filters: [
      ...personFilters(""),
      enumFlt("status", "Status", "status", EMPLOYEE_STATUSES),
      enumFlt("employmentType", "Employment type", "employmentType", EMPLOYMENT_TYPES),
      enumFlt("gender", "Gender", "gender", GENDERS),
      flt("dateOfJoining", "Date of joining", "date", "dateOfJoining"),
      flt("dateOfLeaving", "Date of leaving", "date", "dateOfLeaving"),
      flt("baseSalary", "Monthly gross", "number", "baseSalary", { sensitive: "pay" }),
    ],
    defaultColumns: ["employeeCode", "name", "department", "designation", "plant", "status", "dateOfJoining"],
    base: (companyId) => ({ companyId }),
    orderBy: [{ employeeCode: "asc" }],
    find: (c, args) => rows(c.employee.findMany(args as Prisma.EmployeeFindManyArgs)),
  },
  {
    key: "attendance", label: "Attendance (daily)", description: "One row per employee per day; date range required (up to 93 days)",
    permission: "attendance.view", minScope: "OWN", scoping: "employee",
    period: { kind: "range", required: true, maxDays: ATTENDANCE_MAX_DAYS, label: "Attendance date", where: dateRange("date") },
    columns: [
      ...personColumns(P),
      col("date", "Date", "date", "date"),
      col("status", "Status", "string", "status"),
      col("shift", "Shift", "string", "shiftType.name"),
      { key: "checkIn", label: "Check-in", type: "string", paths: ["checkInAt"], get: timeOf("checkInAt") },
      { key: "checkOut", label: "Check-out", type: "string", paths: ["checkOutAt"], get: timeOf("checkOutAt") },
      col("workedMinutes", "Worked minutes", "number", "workedMinutes"),
      { key: "workedHours", label: "Worked hours", type: "number", paths: ["workedMinutes"], get: (row) => Math.round((Number(at(row, "workedMinutes") ?? 0) / 60) * 100) / 100 },
      col("lateMinutes", "Late minutes", "number", "lateMinutes"),
      col("earlyLeaveMinutes", "Early leave minutes", "number", "earlyLeaveMinutes"),
      col("otMinutes", "OT minutes", "number", "otMinutes"),
      col("source", "Source", "string", "source"),
      col("isRegularized", "Regularized", "boolean", "isRegularized"),
    ],
    filters: [
      ...personFilters(P),
      enumFlt("status", "Status", "status", ATTENDANCE_STATUSES),
      enumFlt("source", "Source", "source", ATTENDANCE_SOURCES),
      flt("lateMinutes", "Late minutes", "number", "lateMinutes"),
      flt("otMinutes", "OT minutes", "number", "otMinutes"),
      flt("workedMinutes", "Worked minutes", "number", "workedMinutes"),
      flt("isRegularized", "Regularized", "boolean", "isRegularized"),
    ],
    defaultColumns: ["employeeCode", "employeeName", "date", "status", "checkIn", "checkOut", "workedHours", "lateMinutes"],
    base: (companyId) => ({ companyId }),
    orderBy: [{ date: "asc" }, { employeeId: "asc" }],
    find: (c, args) => rows(c.attendanceRecord.findMany(args as Prisma.AttendanceRecordFindManyArgs)),
  },
  {
    key: "leave", label: "Leave requests", description: "Leave applications; the period matches leave overlapping it",
    permission: "leave.approve", minScope: "OWN", scoping: "employee",
    period: { kind: "range", required: false, label: "Leave dates", where: (p) => ({ startDate: { lte: p.toDate }, endDate: { gte: p.fromDate } }) },
    columns: [
      ...personColumns(P),
      col("leaveType", "Leave type", "string", "leaveType.name"),
      col("leaveCode", "Leave code", "string", "leaveType.code"),
      col("startDate", "From", "date", "startDate"),
      col("endDate", "To", "date", "endDate"),
      col("days", "Days", "number", "days"),
      col("isHalfDay", "Half day", "boolean", "isHalfDay"),
      col("status", "Status", "string", "status"),
      col("reason", "Reason", "string", "reason"),
      col("appliedOn", "Applied on", "date", "createdAt", { instant: true }),
      col("reviewedOn", "Reviewed on", "date", "reviewedAt", { instant: true }),
      nameCol("reviewer", "Reviewed by", "reviewer."),
    ],
    filters: [
      ...personFilters(P),
      enumFlt("status", "Status", "status", LEAVE_STATUSES),
      flt("leaveType", "Leave type", "string", "leaveType.name"),
      flt("startDate", "From", "date", "startDate"),
      flt("endDate", "To", "date", "endDate"),
      flt("days", "Days", "number", "days"),
    ],
    defaultColumns: ["employeeCode", "employeeName", "leaveType", "startDate", "endDate", "days", "status"],
    base: (companyId) => ({ employee: { is: { companyId } }, leaveType: { is: { companyId } } }),
    orderBy: [{ startDate: "asc" }, { id: "asc" }],
    find: (c, args) => rows(c.leaveRequest.findMany(args as Prisma.LeaveRequestFindManyArgs)),
  },
  {
    key: "overtime", label: "Overtime", description: "Overtime logs per employee per day",
    permission: "overtime.approve", minScope: "OWN", scoping: "employee",
    period: { kind: "range", required: false, label: "OT date", where: dateRange("date") },
    columns: [
      ...personColumns(P),
      col("date", "Date", "date", "date"),
      col("otType", "OT type", "string", "otType"),
      col("status", "Status", "string", "status"),
      col("plannedMinutes", "Planned minutes", "number", "plannedMinutes"),
      col("actualMinutes", "Actual minutes", "number", "actualMinutes"),
      col("payableMinutes", "Payable minutes", "number", "payableMinutes"),
      col("multiplier", "Multiplier", "number", "multiplier"),
      col("reason", "Reason", "string", "reason"),
    ],
    filters: [
      ...personFilters(P),
      enumFlt("status", "Status", "status", OT_STATUSES),
      enumFlt("otType", "OT type", "otType", OT_TYPES),
      flt("actualMinutes", "Actual minutes", "number", "actualMinutes"),
      flt("date", "Date", "date", "date"),
    ],
    defaultColumns: ["employeeCode", "employeeName", "date", "otType", "actualMinutes", "status"],
    base: (companyId) => ({ companyId }),
    orderBy: [{ date: "asc" }, { employeeId: "asc" }],
    find: (c, args) => rows(c.overtimeLog.findMany(args as Prisma.OvertimeLogFindManyArgs)),
  },
  {
    key: "payslips", label: "Payslips", description: "One payroll month; amounts need pay permission",
    permission: "payroll.payslips.view", minScope: "OWN", scoping: "employee",
    period: { kind: "month", required: true, label: "Payroll month", where: (p) => ({ payrollRun: { is: { month: p.month } } }) },
    columns: [
      ...personColumns(P),
      col("month", "Month", "string", "payrollRun.month"),
      col("runStatus", "Run status", "string", "payrollRun.status"),
      col("workedDays", "Worked days", "number", "workedDays"),
      col("paidDays", "Paid days", "number", "paidDays"),
      col("lopDays", "LOP days", "number", "lopDays"),
      pay("grossEarnings", "Gross earnings", "money", "grossEarnings"),
      pay("otPay", "OT pay", "money", "otPay"),
      pay("lateDeduction", "Late deduction", "money", "lateDeduction"),
      pay("totalDeductions", "Total deductions", "money", "totalDeductions"),
      pay("netPay", "Net pay", "money", "netPay"),
      pay("bankAccount", "Bank account", "string", `${P}bankAccount`),
      pay("bankIfsc", "IFSC", "string", `${P}bankIfsc`),
      pay("panNumber", "PAN", "string", `${P}panNumber`),
      pay("uanNumber", "UAN", "string", `${P}uanNumber`),
      pay("esiNumber", "ESI number", "string", `${P}esiNumber`),
    ],
    filters: [
      ...personFilters(P),
      enumFlt("runStatus", "Run status", "payrollRun.status", PAYROLL_STATUSES),
      flt("lopDays", "LOP days", "number", "lopDays"),
      flt("netPay", "Net pay", "number", "netPay", { sensitive: "pay" }),
    ],
    defaultColumns: ["employeeCode", "employeeName", "department", "month", "paidDays", "lopDays"],
    base: (companyId) => ({ payrollRun: { is: { companyId } } }),
    orderBy: [{ employee: { employeeCode: "asc" } }, { id: "asc" }],
    find: (c, args) => rows(c.payslip.findMany(args as Prisma.PayslipFindManyArgs)),
  },
  {
    key: "separations", label: "Separations", description: "Resignations and exits",
    permission: "separations.view", minScope: "OWN", scoping: "employee",
    period: { kind: "range", required: false, label: "Requested on", where: dateRange("requestedOn") },
    columns: [
      ...personColumns(P),
      col("type", "Type", "string", "type"),
      col("stage", "Stage", "string", "stage"),
      col("reason", "Reason", "string", "reason"),
      col("requestedOn", "Requested on", "date", "requestedOn"),
      col("noticeDays", "Notice days", "number", "noticeDays"),
      col("noticeStart", "Notice start", "date", "noticeStart"),
      col("expectedLastDay", "Expected last day", "date", "expectedLastDay"),
      col("actualLastDay", "Actual last day", "date", "actualLastDay"),
      col("noticeWaivedDays", "Notice waived (days)", "number", "noticeWaivedDays"),
    ],
    filters: [
      ...personFilters(P),
      enumFlt("type", "Type", "type", SEPARATION_TYPES),
      enumFlt("stage", "Stage", "stage", SEPARATION_STAGES),
      flt("requestedOn", "Requested on", "date", "requestedOn"),
      flt("actualLastDay", "Actual last day", "date", "actualLastDay"),
    ],
    defaultColumns: ["employeeCode", "employeeName", "type", "stage", "requestedOn", "expectedLastDay"],
    base: (companyId) => ({ companyId }),
    orderBy: [{ requestedOn: "asc" }, { id: "asc" }],
    find: (c, args) => rows(c.separation.findMany(args as Prisma.SeparationFindManyArgs)),
  },
  {
    key: "recruitment", label: "Recruitment applications", description: "Candidates by opening; CTC needs recruitment.manage",
    permission: "recruitment.view", minScope: "OWN", payPermission: "recruitment.manage", scoping: "recruitment",
    period: { kind: "range", required: false, label: "Applied on", where: dateRange("appliedAt", true) },
    columns: [
      col("candidateName", "Candidate", "string", "candidateName"),
      col("email", "Email", "string", "email"),
      col("phone", "Phone", "string", "phone"),
      col("opening", "Opening", "string", "opening.title"),
      col("plant", "Plant", "string", "opening.locationId", { ref: "location" }),
      col("stage", "Stage", "string", "stage"),
      col("source", "Source", "string", "source"),
      col("rating", "Rating", "number", "rating"),
      col("noticeDays", "Notice days", "number", "noticeDays"),
      col("appliedOn", "Applied on", "date", "appliedAt", { instant: true }),
      col("rejectReason", "Reject reason", "string", "rejectReason"),
      pay("currentCtc", "Current CTC", "money", "currentCtc"),
      pay("expectedCtc", "Expected CTC", "money", "expectedCtc"),
    ],
    filters: [
      enumFlt("stage", "Stage", "stage", STAGES),
      flt("source", "Source", "string", "source"),
      flt("opening", "Opening", "string", "opening.title"),
      flt("rating", "Rating", "number", "rating"),
      flt("appliedOn", "Applied on", "date", "appliedAt", { instant: true }),
      flt("expectedCtc", "Expected CTC", "number", "expectedCtc", { sensitive: "pay" }),
    ],
    defaultColumns: ["candidateName", "opening", "stage", "source", "appliedOn"],
    base: (companyId) => ({ companyId }),
    orderBy: [{ appliedAt: "asc" }, { id: "asc" }],
    find: (c, args) => rows(c.jobApplication.findMany(args as Prisma.JobApplicationFindManyArgs)),
  },
  {
    key: "training", label: "Training certificates", description: "Certificates held, with expiry",
    permission: "training.view", minScope: "OWN", scoping: "employee",
    period: { kind: "range", required: false, label: "Certified on", where: dateRange("certifiedOn") },
    columns: [
      ...personColumns(P),
      col("program", "Programme", "string", "programId", { ref: "program" }),
      col("certificateNo", "Certificate no.", "string", "certificateNo"),
      col("certifiedOn", "Certified on", "date", "certifiedOn"),
      col("expiresOn", "Expires on", "date", "expiresOn"),
      col("score", "Score", "number", "score"),
      { key: "current", label: "Current", type: "boolean", paths: ["supersededAt"], get: (row) => at(row, "supersededAt") == null },
      {
        key: "expired", label: "Expired", type: "boolean", paths: ["expiresOn"],
        get: (row, ctx) => { const value = at(row, "expiresOn"); return value instanceof Date ? value.toISOString().slice(0, 10) < ctx.today : false; },
      },
    ],
    filters: [
      ...personFilters(P),
      flt("certifiedOn", "Certified on", "date", "certifiedOn"),
      flt("expiresOn", "Expires on", "date", "expiresOn"),
      flt("score", "Score", "number", "score"),
      { key: "current", label: "Current (not superseded)", type: "boolean", where: nullFlag("supersededAt", false) },
    ],
    defaultColumns: ["employeeCode", "employeeName", "program", "certifiedOn", "expiresOn", "expired"],
    base: (companyId) => ({ companyId }),
    orderBy: [{ certifiedOn: "asc" }, { id: "asc" }],
    find: (c, args) => rows(c.trainingCertificate.findMany(args as Prisma.TrainingCertificateFindManyArgs)),
  },
  {
    key: "assets", label: "Assets issued", description: "Asset issues to employees, open and returned",
    permission: "assets.view", minScope: "OWN", scoping: "employee",
    period: { kind: "range", required: false, label: "Issued on", where: dateRange("assignedAt", true) },
    columns: [
      ...personColumns(P),
      col("asset", "Asset", "string", "asset.name"),
      col("assetTag", "Asset tag", "string", "asset.assetTag"),
      col("category", "Category", "string", "asset.category"),
      col("serialNumber", "Serial number", "string", "asset.serialNumber"),
      col("assetStatus", "Asset status", "string", "asset.status"),
      col("purchaseCost", "Purchase cost", "money", "asset.purchaseCost"),
      col("issuedOn", "Issued on", "date", "assignedAt", { instant: true }),
      col("dueBackOn", "Due back", "date", "dueBackOn"),
      col("returnedOn", "Returned on", "date", "returnedAt", { instant: true }),
      { key: "returned", label: "Returned", type: "boolean", paths: ["returnedAt"], get: isSet("returnedAt") },
      { key: "acknowledged", label: "Acknowledged", type: "boolean", paths: ["acknowledgedAt"], get: isSet("acknowledgedAt") },
      col("conditionAtIssue", "Condition at issue", "string", "conditionAtIssue"),
      col("conditionAtReturn", "Condition at return", "string", "conditionAtReturn"),
    ],
    filters: [
      ...personFilters(P),
      { key: "returned", label: "Returned", type: "boolean", where: nullFlag("returnedAt", true) },
      flt("category", "Category", "string", "asset.category"),
      enumFlt("assetStatus", "Asset status", "asset.status", ASSET_STATUSES),
      flt("issuedOn", "Issued on", "date", "assignedAt", { instant: true }),
      flt("dueBackOn", "Due back", "date", "dueBackOn"),
    ],
    defaultColumns: ["employeeCode", "employeeName", "asset", "assetTag", "issuedOn", "returned"],
    base: (companyId) => ({ asset: { is: { companyId } } }),
    orderBy: [{ assignedAt: "asc" }, { id: "asc" }],
    find: (c, args) => rows(c.assetAssignment.findMany(args as Prisma.AssetAssignmentFindManyArgs)),
  },
  {
    key: "visitors", label: "Gate visitor passes", description: "Visitor passes at the plants your security desk covers",
    permission: "gate.security", minScope: "PLANT", scoping: "gate",
    period: { kind: "range", required: false, label: "Expected on", where: dateRange("expectedAt", true) },
    columns: [
      col("passNo", "Pass no.", "string", "passNo"),
      col("visitor", "Visitor", "string", "visitor.name"),
      col("organisation", "Organisation", "string", "visitor.organisation"),
      col("phone", "Phone", "string", "visitor.phone"),
      col("purpose", "Purpose", "string", "purpose"),
      col("plant", "Plant", "string", "locationId", { ref: "location" }),
      col("host", "Host", "string", "hostEmployeeId", { ref: "employee" }),
      col("status", "Status", "string", "status"),
      col("expectedOn", "Expected on", "date", "expectedAt", { instant: true }),
      { key: "expectedTime", label: "Expected time", type: "string", paths: ["expectedAt"], get: timeOf("expectedAt") },
      { key: "checkIn", label: "Checked in", type: "string", paths: ["checkInAt"], get: dateTimeOf("checkInAt") },
      { key: "checkOut", label: "Checked out", type: "string", paths: ["checkOutAt"], get: dateTimeOf("checkOutAt") },
      col("safetyBriefed", "Safety briefed", "boolean", "safetyBriefed"),
    ],
    filters: [
      enumFlt("status", "Status", "status", GATE_STATUSES),
      flt("visitor", "Visitor", "string", "visitor.name"),
      flt("organisation", "Organisation", "string", "visitor.organisation"),
      flt("purpose", "Purpose", "string", "purpose"),
      flt("expectedOn", "Expected on", "date", "expectedAt", { instant: true }),
      flt("safetyBriefed", "Safety briefed", "boolean", "safetyBriefed"),
    ],
    defaultColumns: ["passNo", "visitor", "organisation", "plant", "host", "status", "expectedOn"],
    base: (companyId) => ({ companyId }),
    orderBy: [{ expectedAt: "asc" }, { id: "asc" }],
    find: (c, args) => rows(c.visitorPass.findMany(args as Prisma.VisitorPassFindManyArgs)),
  },
];

export const DATASETS: Readonly<Record<DatasetKey, DatasetDef>> = Object.fromEntries(DATASET_LIST.map((d) => [d.key, d])) as Record<DatasetKey, DatasetDef>;

export function isDatasetKey(value: unknown): value is DatasetKey {
  return typeof value === "string" && (DATASET_KEYS as readonly string[]).includes(value);
}

const columnOf = (ds: DatasetDef, key: string) => ds.columns.find((c) => c.key === key);
const filterOf = (ds: DatasetDef, key: string) => ds.filters.find((f) => f.key === key);

// ---------- Config schema ----------

export const RELATIVE_PRESETS = ["today", "yesterday", "last7", "last30", "thisMonth", "lastMonth"] as const;
export type RelativePreset = (typeof RELATIVE_PRESETS)[number];
export const AGGREGATES = ["count", "sum", "avg"] as const;

const dateString = z.string().regex(DATE_ONLY_RE, "Use YYYY-MM-DD").refine((v) => parseDateOnly(v) !== null, "Not a real date");
const periodSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("dates"), from: dateString, to: dateString }).strict(),
  z.object({ kind: z.literal("relative"), preset: z.enum(RELATIVE_PRESETS) }).strict(),
  z.object({ kind: z.literal("month"), month: z.union([z.string().regex(MONTH_RE, "Use YYYY-MM"), z.enum(["current", "previous"])]) }).strict(),
]);
const filterSchema = z.object({ field: z.string().min(1).max(64), op: z.enum(OPS), value: z.unknown() }).strict();
const aggregateSchema = z.object({ fn: z.enum(AGGREGATES), column: z.string().max(64).optional() }).strict();

export type NormalValue = string | number | boolean | string[] | [string, string];

/** A filter value checked against its field type; never passed on unchecked. */
export function normaliseFilterValue(def: FilterDef, op: FilterOp, value: unknown): { ok: true; value: NormalValue } | { ok: false; error: string } {
  if (!FILTER_OPS[def.type].includes(op)) return { ok: false, error: `${def.label} cannot use "${op}"` };
  const text = (v: unknown) => (typeof v === "string" && v.trim().length > 0 && v.length <= 200 ? v.trim() : null);
  if (def.type === "boolean") return typeof value === "boolean" ? { ok: true, value } : { ok: false, error: `${def.label} must be yes or no` };
  if (def.type === "number") {
    const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
    return Number.isFinite(n) && Math.abs(n) < 1e12 ? { ok: true, value: n } : { ok: false, error: `${def.label} must be a number` };
  }
  if (def.type === "date") {
    if (op === "between") {
      if (!Array.isArray(value) || value.length !== 2) return { ok: false, error: `${def.label} needs a from and a to date` };
      const [from, to] = value.map((v) => (typeof v === "string" && parseDateOnly(v) ? v : null));
      if (!from || !to) return { ok: false, error: `${def.label} dates must be YYYY-MM-DD` };
      return from <= to ? { ok: true, value: [from, to] } : { ok: false, error: `${def.label}: the from date is after the to date` };
    }
    return typeof value === "string" && parseDateOnly(value) ? { ok: true, value } : { ok: false, error: `${def.label} must be a YYYY-MM-DD date` };
  }
  const allowed = (v: string) => def.type !== "enum" || (def.options ?? []).includes(v);
  if (op === "in") {
    if (!Array.isArray(value) || value.length === 0 || value.length > 50) return { ok: false, error: `${def.label} needs 1 to 50 values` };
    const list = value.map(text);
    if (list.some((v) => v === null || !allowed(v))) return { ok: false, error: `${def.label} has a value that is not allowed` };
    return { ok: true, value: [...new Set(list as string[])] };
  }
  const one = text(value);
  if (one === null || !allowed(one)) return { ok: false, error: `${def.label} has a value that is not allowed` };
  return { ok: true, value: one };
}

const aggregateKey = (a: { fn: string; column?: string }) => (a.fn === "count" ? "count" : `${a.fn}_${a.column}`);
const isNumeric = (c: ColumnDef) => c.type === "number" || c.type === "money";

export const reportConfigSchema = z.object({
  dataset: z.enum(DATASET_KEYS),
  columns: z.array(z.string().min(1).max(64)).max(MAX_COLUMNS).default([]),
  filters: z.array(filterSchema).max(MAX_FILTERS).default([]),
  period: periodSchema.optional(),
  groupBy: z.object({
    fields: z.array(z.string().min(1).max(64)).min(1).max(3),
    aggregates: z.array(aggregateSchema).min(1).max(10),
  }).strict().optional(),
  sort: z.object({ column: z.string().min(1).max(80), dir: z.enum(["asc", "desc"]).default("asc") }).strict().optional(),
}).strict().superRefine((config, ctx) => {
  const ds = DATASETS[config.dataset];
  const issue = (message: string, path: (string | number)[]) => ctx.addIssue({ code: "custom", message, path });
  const seen = new Set<string>();
  config.columns.forEach((key, i) => {
    if (!columnOf(ds, key)) issue(`Unknown column "${key}" for ${ds.label}`, ["columns", i]);
    else if (seen.has(key)) issue(`Column "${key}" is listed twice`, ["columns", i]);
    seen.add(key);
  });
  if (!config.groupBy && config.columns.length === 0) issue("Choose at least one column", ["columns"]);
  config.filters.forEach((f, i) => {
    const def = filterOf(ds, f.field);
    if (!def) return issue(`Unknown filter "${f.field}" for ${ds.label}`, ["filters", i, "field"]);
    const checked = normaliseFilterValue(def, f.op, f.value);
    if (!checked.ok) issue(checked.error, ["filters", i, "value"]);
  });
  if (config.period && !ds.period) issue(`${ds.label} has no date period`, ["period"]);
  if (!config.period && ds.period?.required) issue(`${ds.period.label} is required for ${ds.label}`, ["period"]);
  if (config.period && ds.period) {
    if (ds.period.kind === "month" && config.period.kind !== "month") issue(`${ds.label} needs a payroll month`, ["period"]);
    if (config.period.kind === "dates") {
      const days = daysBetween(config.period.from, config.period.to);
      if (days < 0) issue("The from date is after the to date", ["period", "to"]);
      else if (ds.period.maxDays && days + 1 > ds.period.maxDays) issue(`${ds.label} covers at most ${ds.period.maxDays} days`, ["period", "to"]);
    }
  }
  const output = new Set<string>(config.groupBy ? [] : config.columns);
  if (config.groupBy) {
    config.groupBy.fields.forEach((key, i) => {
      const c = columnOf(ds, key);
      if (!c) issue(`Unknown group field "${key}"`, ["groupBy", "fields", i]);
      else if (isNumeric(c)) issue(`${c.label} is a number and cannot be grouped`, ["groupBy", "fields", i]);
      output.add(key);
    });
    config.groupBy.aggregates.forEach((a, i) => {
      if (a.fn === "count") { if (a.column) issue("Count does not take a column", ["groupBy", "aggregates", i, "column"]); }
      else {
        const c = a.column ? columnOf(ds, a.column) : undefined;
        if (!c || !isNumeric(c)) issue(`${a.fn} needs a number column`, ["groupBy", "aggregates", i, "column"]);
      }
      output.add(aggregateKey(a));
    });
  }
  if (config.sort && !output.has(config.sort.column)) issue(`Sort column "${config.sort.column}" is not in the report`, ["sort", "column"]);
});

export type ReportConfig = z.infer<typeof reportConfigSchema>;

function daysBetween(from: string, to: string) {
  return Math.round((parseDateOnly(to)!.getTime() - parseDateOnly(from)!.getTime()) / 86_400_000);
}

// ---------- Access ----------

export interface ReportAccess {
  dataset: DatasetKey;
  /** Scope of the dataset permission. */
  scope: PermissionScope;
  /** Scope of the report permission the run goes through (reports.build / reports.view). */
  gateScope: PermissionScope;
  /** Scope of the dataset's pay permission (NONE = no sensitive columns). */
  payScope: PermissionScope;
  /** Module-specific row filter (recruitment, gate) resolved for this session. */
  custom?: Where;
}

/**
 * What `session` may see of a dataset through `gate`, or null for nothing.
 * Never throws and never audits: callers turn null into a 403 (interactive)
 * or a skipped recipient (scheduled).
 */
export async function datasetAccess(session: ReportSession, key: DatasetKey, gate: ReportGate): Promise<ReportAccess | null> {
  if (session.role === "CONTRACTOR") return null;
  const ds = DATASETS[key];
  const gateScope = await permissionScope(session, gate);
  if (gateScope === "NONE") return null;
  const scope = await permissionScope(session, ds.permission);
  if (scope === "NONE" || !scopeAtLeast(scope, ds.minScope)) return null;
  if (ds.scoping === "recruitment") {
    const viewer = await recruitViewer(session);
    if (viewer.view === "NONE" && !viewer.canManage) return null;
    return { dataset: key, scope, gateScope, payScope: viewer.showPay ? viewer.manage : "NONE", custom: applicationWhere(viewer) };
  }
  if (ds.scoping === "gate") {
    // Gate passes are plant data: a team-only report grant does not reach them.
    if (!scopeAtLeast(gateScope, "PLANT")) return null;
    const desk = await deskAccess(session);
    if (!desk) return null;
    return { dataset: key, scope, gateScope, payScope: "NONE", custom: { companyId: session.companyId, ...(desk.plants ? { locationId: { in: desk.plants } } : {}) } };
  }
  const payScope = await permissionScope(session, ds.payPermission ?? "employees.pay.view");
  return { dataset: key, scope, gateScope, payScope };
}

/** Columns, filters and aggregate inputs of a config that need pay permission. */
export function sensitiveFieldsUsed(config: ReportConfig): string[] {
  const ds = DATASETS[config.dataset];
  const used = new Set<string>();
  const columnKeys = [...config.columns, ...(config.groupBy?.fields ?? []), ...(config.groupBy?.aggregates.map((a) => a.column).filter((c): c is string => !!c) ?? [])];
  for (const key of columnKeys) { const c = columnOf(ds, key); if (c?.sensitive) used.add(c.label); }
  for (const f of config.filters) { const def = filterOf(ds, f.field); if (def?.sensitive) used.add(def.label); }
  return [...used];
}

/** Sensitive fields of `config` that `access` may not use (empty = allowed). */
export function deniedFields(config: ReportConfig, access: ReportAccess): string[] {
  return access.payScope === "NONE" ? sensitiveFieldsUsed(config) : [];
}

export interface DatasetInfo {
  key: DatasetKey;
  label: string;
  description: string;
  period: { kind: "range" | "month"; required: boolean; label: string; maxDays?: number } | null;
  columns: { key: string; label: string; type: ColumnType; sensitive: boolean; groupable: boolean }[];
  filters: { key: string; label: string; type: FilterType; ops: FilterOp[]; options?: readonly string[] }[];
  defaultColumns: string[];
  /**
   * Roles whose grants (company overrides, else defaults) include this
   * dataset's pay permission. The Save dialog warns before sharing a report
   * that uses pay fields with a role outside this list: they could not run it.
   */
  payRoles: Role[];
}

const SHARE_ROLES: Role[] = ["ADMIN", "HR", "MANAGER", "EMPLOYEE"];

/** Datasets the session may report on through `gate`, minus sensitive fields it may not use. */
export async function listDatasets(session: ReportSession, gate: ReportGate): Promise<DatasetInfo[]> {
  const out: DatasetInfo[] = [];
  // One session object per role, so permissionScope reads each role's overrides once.
  const roleSessions = SHARE_ROLES.map((role) => ({ companyId: session.companyId, role }));
  for (const ds of DATASET_LIST) {
    const access = await datasetAccess(session, ds.key, gate);
    if (!access) continue;
    const payOk = access.payScope !== "NONE";
    const payRoles: Role[] = [];
    if (ds.scoping !== "gate") {
      for (const rs of roleSessions) if ((await permissionScope(rs, ds.payPermission ?? "employees.pay.view")) !== "NONE") payRoles.push(rs.role);
    }
    out.push({
      key: ds.key, label: ds.label, description: ds.description,
      period: ds.period ? { kind: ds.period.kind, required: ds.period.required, label: ds.period.label, maxDays: ds.period.maxDays } : null,
      columns: ds.columns.filter((c) => payOk || !c.sensitive).map((c) => ({ key: c.key, label: c.label, type: c.type, sensitive: !!c.sensitive, groupable: !isNumeric(c) })),
      filters: ds.filters.filter((f) => payOk || !f.sensitive).map((f) => ({ key: f.key, label: f.label, type: f.type, ops: FILTER_OPS[f.type], ...(f.options ? { options: f.options } : {}) })),
      defaultColumns: ds.defaultColumns,
      payRoles,
    });
  }
  return out;
}

// ---------- Engine ----------

/** Read a static dotted path from a selected row. */
export function at(row: unknown, path: string): unknown {
  let node: unknown = row;
  for (const part of path.split(".")) {
    if (node == null || typeof node !== "object") return null;
    node = (node as Row)[part];
  }
  return node ?? null;
}

/** Prisma `select` for static dotted paths (every segment but the last is a to-one relation). */
export function selectFor(paths: string[]): Where {
  const root: Where = { id: true };
  for (const path of paths) {
    const parts = path.split(".");
    let node = root;
    for (const part of parts.slice(0, -1)) {
      const existing = node[part];
      if (!existing || existing === true) node[part] = { select: {} };
      node = (node[part] as { select: Where }).select;
    }
    node[parts[parts.length - 1]] = true;
  }
  return root;
}

/** Nest a condition under a static dotted path, with `is` for each relation. */
export function whereAt(path: string, condition: unknown): Where {
  const parts = path.split(".");
  let out: unknown = { [parts[parts.length - 1]]: condition };
  for (const part of parts.slice(0, -1).reverse()) out = { [part]: { is: out } };
  return out as Where;
}

function filterWhere(def: FilterDef, op: FilterOp, value: NormalValue, tz: string): Where {
  if (def.where) return def.where(op, value);
  const path = def.path!;
  if (def.type === "date") {
    const [from, to] = op === "between" ? (value as [string, string]) : [value as string, value as string];
    if (def.instant) {
      const start = zonedDateTimeToUtc(from, "00:00", tz)!;
      const end = zonedDateTimeToUtc(addCalendarDays(parseDateOnly(to)!, 1).toISOString().slice(0, 10), "00:00", tz)!;
      const cond = op === "gte" ? { gte: start } : op === "lte" ? { lt: end } : { gte: start, lt: end };
      return whereAt(path, cond);
    }
    const cond = op === "gte" ? { gte: parseDateOnly(from) } : op === "lte" ? { lte: parseDateOnly(to) } : { gte: parseDateOnly(from), lte: parseDateOnly(to) };
    return whereAt(path, cond);
  }
  switch (op) {
    case "eq": return whereAt(path, { equals: value }); // string columns compare case-insensitively (MySQL collation)
    case "in": return whereAt(path, { in: value });
    case "gte": return whereAt(path, { gte: value });
    case "lte": return whereAt(path, { lte: value });
    case "contains": return whereAt(path, { contains: value });
    default: throw new Error(`Unsupported filter operator ${op}`);
  }
}

/** Resolve a period against the company calendar (`today` = YYYY-MM-DD there). */
export function resolvePeriod(period: NonNullable<ReportConfig["period"]>, today: string, tz: string): ResolvedPeriod {
  const day = parseDateOnly(today)!;
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const monthBounds = (month: string) => {
    const [y, m] = month.split("-").map(Number);
    return { from: `${month}-01`, to: iso(new Date(Date.UTC(y, m, 0))), month };
  };
  const shiftMonth = (month: string, by: number) => {
    const [y, m] = month.split("-").map(Number);
    const d = new Date(Date.UTC(y, m - 1 + by, 1));
    return iso(d).slice(0, 7);
  };
  let range: { from: string; to: string; month?: string };
  if (period.kind === "dates") range = { from: period.from, to: period.to };
  else if (period.kind === "month") {
    const current = today.slice(0, 7);
    range = monthBounds(period.month === "current" ? current : period.month === "previous" ? shiftMonth(current, -1) : period.month);
  } else {
    switch (period.preset) {
      case "today": range = { from: today, to: today }; break;
      case "yesterday": { const y = iso(addCalendarDays(day, -1)); range = { from: y, to: y }; break; }
      case "last7": range = { from: iso(addCalendarDays(day, -6)), to: today }; break;
      case "last30": range = { from: iso(addCalendarDays(day, -29)), to: today }; break;
      case "thisMonth": range = { ...monthBounds(today.slice(0, 7)), to: today }; break;
      case "lastMonth": range = monthBounds(shiftMonth(today.slice(0, 7), -1)); break;
    }
  }
  const fromDate = parseDateOnly(range.from)!;
  const toDate = parseDateOnly(range.to)!;
  return {
    ...range, fromDate, toDate,
    month: range.month ?? (range.from.slice(0, 7) === range.to.slice(0, 7) ? range.from.slice(0, 7) : undefined),
    startInstant: zonedDateTimeToUtc(range.from, "00:00", tz)!,
    endInstant: zonedDateTimeToUtc(iso(addCalendarDays(toDate, 1)), "00:00", tz)!,
  };
}

function formatValue(c: ColumnDef, raw: unknown, ctx: Ctx): Value {
  if (raw == null) return null;
  switch (c.type) {
    case "date":
      return raw instanceof Date ? (c.instant ? todayISO(raw, ctx.tz) : raw.toISOString().slice(0, 10)) : null;
    case "number":
    case "money": {
      const n = Number(raw);
      return Number.isFinite(n) ? (c.type === "money" ? Math.round(n * 100) / 100 : n) : null;
    }
    case "boolean":
      return Boolean(raw);
    default:
      return String(raw);
  }
}

async function resolveRefs(client: ReportClient, companyId: string, columns: ColumnDef[], source: Row[]) {
  const refs = new Map<RefKind, Map<string, string>>();
  for (const kind of new Set(columns.map((c) => c.ref).filter((r): r is RefKind => !!r))) {
    const ids = [...new Set(columns.filter((c) => c.ref === kind).flatMap((c) => source.map((row) => at(row, c.paths[0]))).filter((v): v is string => typeof v === "string"))];
    const names = new Map<string, string>();
    if (ids.length) {
      if (kind === "location") for (const l of await client.location.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, name: true } })) names.set(l.id, l.name);
      if (kind === "program") for (const p of await client.trainingProgram.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, title: true } })) names.set(p.id, p.title);
      if (kind === "employee") for (const e of await client.employee.findMany({ where: { companyId, id: { in: ids } }, select: { id: true, firstName: true, lastName: true } })) names.set(e.id, `${e.firstName} ${e.lastName}`.trim());
    }
    refs.set(kind, names);
  }
  return refs;
}

export interface ReportColumn { key: string; label: string; type: ColumnType }
export interface ReportResult {
  dataset: DatasetKey;
  columns: ReportColumn[];
  rows: Record<string, Value>[];
  /** Rows in `rows` (after grouping). */
  rowCount: number;
  /** More source rows existed than were read (ROW_CAP, or the preview limit); grouped totals are then partial. */
  truncated: boolean;
  cap: number;
  period: { from: string; to: string; month?: string } | null;
}

/** Row-level where for a dataset under `access` (company, scope, report grant and, with pay columns, pay scope). */
async function scopeWhere(session: ReportSession, ds: DatasetDef, access: ReportAccess, usesPay: boolean): Promise<Where> {
  if (ds.scoping === "recruitment" || ds.scoping === "gate") return access.custom ?? { id: { in: [] } };
  const fragments: Prisma.EmployeeWhereInput[] = [
    { companyId: session.companyId },
    await scopedEmployeeWhere(session, access.scope),
    await scopedEmployeeWhere(session, access.gateScope),
  ];
  if (usesPay) fragments.push(await scopedEmployeeWhere(session, access.payScope));
  const employee = { AND: fragments };
  const where: Where = ds.scoping === "self" ? employee : { employee: { is: employee } };
  // Below plant level, payslips are visible only once the run is locked (as on the payslips page).
  if (ds.key === "payslips" && !scopeAtLeast(access.scope, "PLANT")) return { AND: [where, { payrollRun: { is: { status: "LOCKED" } } }] };
  return where;
}

/**
 * Run a validated config for `session` within `access`. Throws if the config
 * uses fields the access does not allow (callers check `deniedFields` first
 * to answer with a clear 403).
 */
export async function runReport(options: {
  session: ReportSession;
  access: ReportAccess;
  config: ReportConfig;
  client?: ReportClient;
  now?: Date;
  /** Output rows to return (preview); source reads stay capped at ROW_CAP. */
  limit?: number;
}): Promise<ReportResult> {
  const { session, access, config } = options;
  const client = options.client ?? db;
  if (access.dataset !== config.dataset) throw new Error("Access is for another dataset");
  if (deniedFields(config, access).length) throw new Error("Config uses fields this access does not allow");
  const ds = DATASETS[config.dataset];
  const settings = await getCompanySettings(session.companyId, client);
  const tz = settings.timezone;
  const ctx: Ctx = { tz, today: todayISO(options.now ?? new Date(), tz) };
  const period = config.period && ds.period ? resolvePeriod(config.period, ctx.today, tz) : null;
  const usesPay = sensitiveFieldsUsed(config).length > 0;

  const filters = config.filters.map((f) => {
    const def = filterOf(ds, f.field)!;
    const checked = normaliseFilterValue(def, f.op, f.value);
    if (!checked.ok) throw new Error(checked.error);
    return filterWhere(def, f.op, checked.value, tz);
  });
  const where: Where = { AND: [ds.base(session.companyId), await scopeWhere(session, ds, access, usesPay), ...(period ? [ds.period!.where(period)] : []), ...filters] };

  const outputKeys = config.groupBy ? [...config.groupBy.fields, ...config.groupBy.aggregates.map((a) => a.column).filter((c): c is string => !!c)] : config.columns;
  const needed = [...new Set(outputKeys)].map((key) => columnOf(ds, key)!);
  const limit = Math.max(1, Math.min(options.limit ?? ROW_CAP, ROW_CAP));
  // Sorting and grouping work on the whole (capped) set: cutting to the
  // preview limit first would sort only the first rows in default order.
  const take = config.groupBy || config.sort ? ROW_CAP : limit;
  const source = await ds.find(client, { where, select: selectFor(needed.flatMap((c) => c.paths)), orderBy: sourceOrderBy(ds, config), take: take + 1 });
  let truncated = source.length > take;
  if (truncated) source.length = take;
  const refs = await resolveRefs(client, session.companyId, needed, source);
  const valueOf = (c: ColumnDef, row: Row): Value => {
    if (c.get) return c.get(row, ctx);
    const raw = at(row, c.paths[0]);
    if (c.ref) return typeof raw === "string" ? refs.get(c.ref)?.get(raw) ?? null : null;
    return formatValue(c, raw, ctx);
  };
  const flat = source.map((row) => Object.fromEntries(needed.map((c) => [c.key, valueOf(c, row)])) as Record<string, Value>);

  let columns: ReportColumn[];
  let out: Record<string, Value>[];
  if (config.groupBy) {
    const groupCols = config.groupBy.fields.map((key) => columnOf(ds, key)!);
    const aggregates = config.groupBy.aggregates;
    columns = [
      ...groupCols.map((c) => ({ key: c.key, label: c.label, type: c.type })),
      ...aggregates.map((a) => {
        const c = a.column ? columnOf(ds, a.column)! : null;
        return { key: aggregateKey(a), label: a.fn === "count" ? "Count" : `${a.fn === "sum" ? "Sum" : "Average"} of ${c!.label}`, type: (a.fn === "count" ? "number" : c!.type === "money" ? "money" : "number") as ColumnType };
      }),
    ];
    const groups = new Map<string, { keys: Value[]; count: number; sums: number[]; seen: number[] }>();
    for (const row of flat) {
      const keys = groupCols.map((c) => row[c.key] ?? null);
      const id = JSON.stringify(keys);
      let g = groups.get(id);
      if (!g) groups.set(id, (g = { keys, count: 0, sums: aggregates.map(() => 0), seen: aggregates.map(() => 0) }));
      g.count++;
      aggregates.forEach((a, i) => {
        if (a.fn === "count" || !a.column) return;
        const v = row[a.column];
        if (typeof v === "number") { g!.sums[i] += v; g!.seen[i]++; }
      });
    }
    out = [...groups.values()].map((g) => {
      const record: Record<string, Value> = {};
      groupCols.forEach((c, i) => { record[c.key] = g.keys[i]; });
      aggregates.forEach((a, i) => {
        record[aggregateKey(a)] = a.fn === "count" ? g.count : a.fn === "sum" ? round2(g.sums[i]) : g.seen[i] ? round2(g.sums[i] / g.seen[i]) : null;
      });
      return record;
    });
  } else {
    columns = needed.map((c) => ({ key: c.key, label: c.label, type: c.type }));
    out = flat;
  }

  if (config.sort) {
    const key = config.sort.column;
    const dir = config.sort.dir === "desc" ? -1 : 1;
    out.sort((a, b) => compareValues(a[key], b[key]) * dir);
  }
  if (out.length > limit) { out = out.slice(0, limit); truncated = true; }
  return { dataset: config.dataset, columns, rows: out, rowCount: out.length, truncated, cap: limit, period: period ? { from: period.from, to: period.to, ...(period.month ? { month: period.month } : {}) } : null };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Source order for a run. A plain (non-grouped) sort on a column stored in
 * one static path is pushed into the query ahead of the dataset order, so
 * when more rows exist than ROW_CAP the rows read are the first in the
 * requested order. Computed and id-resolved columns are sorted in memory only.
 */
export function sourceOrderBy(ds: DatasetDef, config: Pick<ReportConfig, "groupBy" | "sort">): Record<string, unknown>[] {
  if (!config.sort || config.groupBy) return ds.orderBy;
  const c = columnOf(ds, config.sort.column);
  if (!c || c.get || c.ref || c.paths.length !== 1) return ds.orderBy;
  const parts = c.paths[0].split(".");
  let order: unknown = config.sort.dir === "desc" ? "desc" : "asc";
  for (const part of [...parts].reverse()) order = { [part]: order };
  return [order as Record<string, unknown>, ...ds.orderBy];
}

function compareValues(a: Value, b: Value): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

// ---------- CSV ----------

/**
 * CSV for a result: label header, CRLF lines. Text cells go through
 * escapeCsvCell (quotes, and a leading apostrophe on cells starting with
 * = + - @ tab or CR, so a spreadsheet never runs them as formulas). Numbers
 * are written bare: they come from the engine, not from user text.
 * No BOM: add CSV_BOM when sending the file.
 */
export function reportCsv(result: Pick<ReportResult, "columns" | "rows">): string {
  const cell = (c: ReportColumn, v: Value) => {
    if (v == null) return '""';
    if ((c.type === "number" || c.type === "money") && typeof v === "number" && Number.isFinite(v)) return String(v);
    if (typeof v === "boolean") return v ? '"Yes"' : '"No"';
    return escapeCsvCell(v);
  };
  return [
    result.columns.map((c) => escapeCsvCell(c.label)).join(","),
    ...result.rows.map((row) => result.columns.map((c) => cell(c, row[c.key] ?? null)).join(",")),
  ].join("\r\n");
}

/** Safe download file name from a report name. */
export function csvFileName(name: string, suffix = "") {
  const base = name.normalize("NFKD").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "report";
  return `${base}${suffix ? `-${suffix}` : ""}.csv`;
}

// ---------- Interactive access and recipients ----------

/**
 * Access for an interactive run (builder, saved report, snapshot download):
 * 403 (audited, like requirePermission) when the session cannot see the
 * dataset through `gate` or the config uses pay fields it may not see.
 */
export async function requireReportAccess(session: ReportSession, config: ReportConfig, gate: ReportGate): Promise<ReportAccess> {
  const access = await datasetAccess(session, config.dataset, gate);
  const denied = access ? deniedFields(config, access) : [];
  if (access && !denied.length) return access;
  await writeAudit({
    companyId: session.companyId, userId: session.sub, action: "ACCESS_DENIED", entity: "Report",
    meta: { role: session.role, dataset: config.dataset, gate, ...(denied.length ? { fields: denied.slice(0, 20) } : {}) },
  }).catch((error) => logError("audit", error, { action: "ACCESS_DENIED" }));
  if (!access) throw new ApiError(403, `You do not have permission to report on ${DATASETS[config.dataset].label.toLowerCase()}`);
  throw new ApiError(403, `You do not have permission to see these pay fields: ${denied.join(", ")}`);
}

/**
 * Report sessions for active users of one company, keyed by user id. A
 * recipient's run uses exactly what that user would have when signed in.
 */
export async function reportSessions(client: Pick<ReportClient, "user">, companyId: string, userIds: string[]): Promise<Map<string, ReportSession>> {
  const ids = [...new Set(userIds)].filter((id) => typeof id === "string" && id.length > 0);
  if (!ids.length) return new Map();
  const users = await client.user.findMany({
    where: { id: { in: ids }, companyId, isActive: true },
    select: { id: true, role: true, companyId: true, employee: { select: { id: true } } },
  });
  return new Map(users.map((u) => [u.id, { sub: u.id, role: u.role, companyId: u.companyId, employeeId: u.employee?.id ?? null }]));
}

/** Parse a stored config; null when it no longer fits the registry. */
export function storedConfig(dataset: string, configJson: unknown): ReportConfig | null {
  const raw = configJson && typeof configJson === "object" && !Array.isArray(configJson) ? { ...(configJson as Record<string, unknown>), dataset } : null;
  const parsed = reportConfigSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Whether stored CSV (a snapshot) carries pay fields, read
 * from its header row. Used to re-check pay permission at download time even
 * when the saved report's definition changed since the snapshot was taken.
 */
export function csvUsesPay(content: string): boolean {
  // Every dataset's pay labels: the report may have moved to another dataset since.
  const labels = new Set(DATASET_LIST.flatMap((d) => d.columns.filter((c) => c.sensitive).map((c) => c.label)));
  const header = (content.split("\r\n", 1)[0] ?? "").split('","').map((cell) => cell.replace(/^"|"$/g, "").replaceAll('""', '"'));
  return header.some((cell) => labels.has(cell) || [...labels].some((label) => cell === `Sum of ${label}` || cell === `Average of ${label}`));
}
