import type { PermissionScope, Role } from "@prisma/client";
import { db } from "./db";
import { ApiError } from "./errors";
import { logError } from "./logger";

/**
 * Permission catalogue: every action a role may be granted, as `module.action`
 * strings, with a label, a group (for the settings matrix) and the DEFAULT
 * scope per role.
 *
 * The defaults mirror what the code does today (the role checks in the
 * existing routes). A company may override a default per role in
 * `RolePermission`; no row = the default applies. Existing routes keep their
 * role checks for now; new modules call `requirePermission`.
 *
 * Scopes widen in this order: NONE < OWN < TEAM < PLANT < COMPANY.
 *   OWN     – only the user's own employee record
 *   TEAM    – the user and their direct reports
 *   PLANT   – employees of the plants the user may access (UserPlantAccess)
 *   COMPANY – the whole company (still narrowed by plant access, see plant-scope.ts)
 */

export const ROLES = ["ADMIN", "HR", "MANAGER", "EMPLOYEE", "CONTRACTOR"] as const satisfies readonly Role[];
export const SCOPES = ["NONE", "OWN", "TEAM", "PLANT", "COMPANY"] as const satisfies readonly PermissionScope[];

const RANK: Record<PermissionScope, number> = { NONE: 0, OWN: 1, TEAM: 2, PLANT: 3, COMPANY: 4 };

/** True when `scope` grants at least as much as `min`. */
export function scopeAtLeast(scope: PermissionScope, min: PermissionScope): boolean {
  return RANK[scope] >= RANK[min];
}

type Grants = Record<Role, PermissionScope>;

/** Scopes an override may choose for a permission (NONE is always allowed). */
const ALL: PermissionScope[] = [...SCOPES];
const ORG: PermissionScope[] = ["NONE", "PLANT", "COMPANY"];
const SELF: PermissionScope[] = ["NONE", "OWN"];
const ON_OFF: PermissionScope[] = ["NONE", "COMPANY"];

export interface PermissionDef {
  label: string;
  group: string;
  description?: string;
  /** Scopes that make sense for this action; overrides outside the list are refused. */
  scopes: PermissionScope[];
  defaults: Grants;
}

const g = (ADMIN: PermissionScope, HR: PermissionScope, MANAGER: PermissionScope, EMPLOYEE: PermissionScope, CONTRACTOR: PermissionScope = "NONE"): Grants =>
  ({ ADMIN, HR, MANAGER, EMPLOYEE, CONTRACTOR });

// Common default rows (ADMIN, HR, MANAGER, EMPLOYEE, CONTRACTOR).
const ADMIN_ONLY = g("COMPANY", "NONE", "NONE", "NONE");
const ADMIN_HR = g("COMPANY", "COMPANY", "NONE", "NONE");
const APPROVER = g("COMPANY", "COMPANY", "TEAM", "NONE");
const SELF_SERVICE = g("OWN", "OWN", "OWN", "OWN");
const VIEW_ALL_TEAM_OWN = g("COMPANY", "COMPANY", "TEAM", "OWN");

const CATALOGUE = {
  // Employees
  "employees.view": { label: "View employees", group: "Employees", scopes: ALL, defaults: VIEW_ALL_TEAM_OWN, description: "Directory and profiles; managers see themself and direct reports" },
  "employees.pay.view": { label: "View pay, bank and statutory numbers", group: "Employees", scopes: ORG, defaults: ADMIN_HR, description: "Managers get these fields stripped today" },
  "employees.edit": { label: "Add and edit employees", group: "Employees", scopes: ORG, defaults: ADMIN_HR },
  "employees.exit": { label: "Exit, rehire or change leaving date", group: "Employees", scopes: ORG, defaults: ADMIN_ONLY },
  "separations.view": { label: "View resignations and exits", group: "Employees", scopes: ALL, defaults: VIEW_ALL_TEAM_OWN },
  "separations.initiate": { label: "Start termination, retirement or end of contract", group: "Employees", scopes: ORG, defaults: ADMIN_HR },
  "separations.relieve": { label: "Relieve an employee at the end of notice", group: "Employees", scopes: ORG, defaults: ADMIN_HR },
  "separations.absconding": { label: "Record absconding notices and declare absconding", group: "Employees", scopes: ORG, defaults: ADMIN_HR },
  "employees.delete": { label: "Delete employee records", group: "Employees", scopes: ORG, defaults: ADMIN_ONLY },
  "employees.login.manage": { label: "Create logins and terminal PINs", group: "Employees", scopes: ORG, defaults: ADMIN_HR },
  "documents.verify": { label: "Verify employee documents", group: "Employees", scopes: ORG, defaults: ADMIN_HR },

  // Attendance
  "attendance.view": { label: "View attendance records", group: "Attendance", scopes: ALL, defaults: g("COMPANY", "COMPANY", "OWN", "OWN"), description: "The attendance list shows managers only their own card today" },
  "attendance.correct": { label: "Correct attendance (regularization, late adjustments, sheet)", group: "Attendance", scopes: ORG, defaults: ADMIN_HR },
  "attendance.lock": { label: "Lock attendance for payroll", group: "Attendance", scopes: ORG, defaults: ADMIN_HR },
  "attendance.verify": { label: "Sign off a department's attendance", group: "Attendance", scopes: ALL, defaults: APPROVER },
  "attendance.unlock": { label: "Request an attendance unlock", group: "Attendance", scopes: ORG, defaults: ADMIN_HR },
  "attendance.devices.manage": { label: "Manage attendance machines and punch imports", group: "Attendance", scopes: ORG, defaults: ADMIN_HR },
  "attendance.extensions.approve": { label: "Approve hour extensions", group: "Attendance", scopes: ALL, defaults: APPROVER },
  "shifts.view": { label: "View shift roster", group: "Attendance", scopes: ALL, defaults: VIEW_ALL_TEAM_OWN },
  "shifts.manage": { label: "Manage shift types and roster", group: "Attendance", scopes: ORG, defaults: ADMIN_HR },
  "devices.manage": { label: "Manage punch devices and kiosks", group: "Attendance", scopes: ORG, defaults: ADMIN_HR },

  // Leave & overtime
  "leave.apply": { label: "Apply for leave", group: "Leave & overtime", scopes: SELF, defaults: SELF_SERVICE },
  "leave.approve": { label: "Approve leave", group: "Leave & overtime", scopes: ALL, defaults: APPROVER },
  "leave.types.manage": { label: "Manage leave types", group: "Leave & overtime", scopes: ON_OFF, defaults: ADMIN_HR },
  "overtime.approve": { label: "Approve overtime", group: "Leave & overtime", scopes: ALL, defaults: APPROVER },

  // Payroll
  "payroll.payslips.view": { label: "View payslips", group: "Payroll", scopes: ALL, defaults: g("COMPANY", "COMPANY", "OWN", "OWN") },
  "payroll.run": { label: "Run payroll", group: "Payroll", scopes: ORG, defaults: ADMIN_HR },
  "payroll.approve": { label: "Approve payroll", group: "Payroll", scopes: ORG, defaults: ADMIN_ONLY },
  "payroll.pay": { label: "Record salary payment", group: "Payroll", scopes: ORG, defaults: ADMIN_ONLY },
  "payroll.hold": { label: "Hold or release an employee's salary", group: "Payroll", scopes: ORG, defaults: ADMIN_HR },
  "compensation.manage": { label: "Manage salary structures and revisions", group: "Payroll", scopes: ORG, defaults: ADMIN_HR },
  "payroll.increments.propose": { label: "Propose increments and promotions", group: "Payroll", scopes: ALL, defaults: APPROVER },
  "payroll.increments.view": { label: "View proposed increments", group: "Payroll", scopes: ALL, defaults: APPROVER },
  "leave.encashment.request": { label: "Request leave encashment", group: "Payroll", scopes: SELF, defaults: SELF_SERVICE },
  "leave.encashment.manage": { label: "Prepare leave encashment for others", group: "Payroll", scopes: ORG, defaults: ADMIN_HR },
  "benefits.manage": { label: "Manage insurance and benefit plans", group: "Payroll", scopes: ON_OFF, defaults: ADMIN_HR },
  "benefits.enrol": { label: "Enrol in benefit plans", group: "Payroll", scopes: ALL, defaults: g("COMPANY", "COMPANY", "OWN", "OWN") },
  "canteen.record": { label: "Record canteen consumption", group: "Canteen", scopes: ORG, defaults: ADMIN_HR },
  "tax.declare": { label: "Choose tax regime and declare investments", group: "Payroll", scopes: SELF, defaults: SELF_SERVICE },
  "tax.verify": { label: "Verify tax declarations and view the TDS register", group: "Payroll", scopes: ORG, defaults: ADMIN_HR },
  "tax.certificates.manage": { label: "Prepare and release Form 16", group: "Payroll", scopes: ORG, defaults: ADMIN_HR },

  // Separation & settlements
  "settlements.prepare": { label: "Prepare full & final settlement", group: "Separation", scopes: ORG, defaults: ADMIN_HR },
  "settlements.approve": { label: "Approve and pay full & final settlement", group: "Separation", scopes: ORG, defaults: ADMIN_ONLY },

  // Finance
  "finance.claims.submit": { label: "Submit expense claims and advance requests", group: "Finance", scopes: SELF, defaults: SELF_SERVICE },
  "finance.review": { label: "Review claims, advances and petty cash", group: "Finance", scopes: ORG, defaults: ADMIN_HR },
  "finance.pay": { label: "Pay out claims and advances", group: "Finance", scopes: ORG, defaults: ADMIN_ONLY },
  "invoices.view": { label: "View client invoices and clients", group: "Finance", scopes: ON_OFF, defaults: g("COMPANY", "COMPANY", "COMPANY", "NONE"), description: "Managers can read all client invoices by default; set to None to hide them" },

  // Compliance
  "compliance.rules.view": { label: "View statutory rules", group: "Compliance", scopes: ON_OFF, defaults: ADMIN_HR },
  "compliance.rules.edit": { label: "Draft statutory rules", group: "Compliance", scopes: ON_OFF, defaults: ADMIN_HR },
  "compliance.rules.review": { label: "Review statutory rules", group: "Compliance", scopes: ON_OFF, defaults: ADMIN_HR },
  "compliance.rules.publish": { label: "Publish statutory rules", group: "Compliance", scopes: ON_OFF, defaults: ADMIN_ONLY },
  "compliance.filings.manage": { label: "Generate PF, ESI and PT returns and record challans", group: "Compliance", scopes: ON_OFF, defaults: ADMIN_HR },

  // Approvals
  "approvals.policies.manage": { label: "Manage approval policies", group: "Approvals", scopes: ON_OFF, defaults: ADMIN_ONLY },
  "approvals.delegate": { label: "Delegate approvals while away", group: "Approvals", scopes: SELF, defaults: g("OWN", "OWN", "OWN", "NONE") },

  // Recruitment
  "recruitment.view": { label: "View openings and candidates", group: "Recruitment", scopes: ALL, defaults: APPROVER },
  "recruitment.manage": { label: "Manage openings and candidates", group: "Recruitment", scopes: ORG, defaults: ADMIN_HR },
  "recruitment.interview": { label: "Record interview feedback", group: "Recruitment", scopes: ALL, defaults: APPROVER },
  "recruitment.offer.approve": { label: "Approve offers", group: "Recruitment", scopes: ORG, defaults: ADMIN_ONLY },
  "recruitment.requisition.raise": { label: "Raise manpower requisitions", group: "Recruitment", scopes: ALL, defaults: APPROVER },

  // Performance
  "performance.goals.manage": { label: "Set goals", group: "Performance", scopes: ALL, defaults: VIEW_ALL_TEAM_OWN },
  "performance.review": { label: "Write appraisals", group: "Performance", scopes: ALL, defaults: APPROVER },
  "performance.calibrate": { label: "Calibrate and finalise ratings", group: "Performance", scopes: ORG, defaults: ADMIN_HR },

  // Training
  "training.view": { label: "View training", group: "Training", scopes: ALL, defaults: VIEW_ALL_TEAM_OWN },
  "training.manage": { label: "Manage programmes and assignments", group: "Training", scopes: ORG, defaults: ADMIN_HR },
  "training.nominate": { label: "Nominate employees for training", group: "Training", scopes: ALL, defaults: APPROVER },

  // Assets
  "assets.view": { label: "View assets", group: "Assets", scopes: ALL, defaults: VIEW_ALL_TEAM_OWN },
  "assets.manage": { label: "Issue and recover assets", group: "Assets", scopes: ORG, defaults: ADMIN_HR },

  // Disciplinary
  "disciplinary.view": { label: "View disciplinary cases", group: "Disciplinary", scopes: ALL, defaults: ADMIN_HR },
  "disciplinary.raise": { label: "Raise a disciplinary case", group: "Disciplinary", scopes: ALL, defaults: APPROVER },
  "disciplinary.decide": { label: "Decide disciplinary action", group: "Disciplinary", scopes: ORG, defaults: ADMIN_HR },
  "letters.manage": { label: "Manage letter templates and issue letters", group: "Disciplinary", scopes: ON_OFF, defaults: ADMIN_HR },

  // Gate
  "gate.passes.request": { label: "Request gate passes", group: "Gate", scopes: SELF, defaults: SELF_SERVICE },
  "gate.passes.approve": { label: "Approve gate passes", group: "Gate", scopes: ALL, defaults: ADMIN_HR }, // managers have never reviewed gate passes (review needs PLANT or wider)
  "gate.security": { label: "Security desk (check visitors and passes)", group: "Gate", scopes: ORG, defaults: ADMIN_HR },
  "gate.visitors.invite": { label: "Invite visitors and request vehicle passes", group: "Gate", scopes: ALL, defaults: g("COMPANY", "COMPANY", "OWN", "OWN") },

  // Canteen
  "canteen.view": { label: "View canteen usage", group: "Canteen", scopes: ALL, defaults: g("COMPANY", "COMPANY", "OWN", "OWN") },
  "canteen.manage": { label: "Manage menus, coupons and deductions", group: "Canteen", scopes: ORG, defaults: ADMIN_HR },

  // Contractors
  "contractors.manage": { label: "Manage labour providers and workers", group: "Contractors", scopes: ORG, defaults: ADMIN_HR },
  "contractors.compliance": { label: "Verify contractor licences and PF/ESI challans", group: "Contractors", scopes: ORG, defaults: ADMIN_HR },
  "alerts.view": { label: "View expiry and compliance alerts", group: "Reports", scopes: ORG, defaults: ADMIN_HR },
  "contractors.portal": { label: "Labour provider portal (own workers and invoices)", group: "Contractors", scopes: SELF, defaults: g("NONE", "NONE", "NONE", "NONE", "OWN") },

  // Reports
  "reports.view": { label: "View reports", group: "Reports", scopes: ALL, defaults: APPROVER },
  "reports.build": { label: "Build, save and schedule reports", group: "Reports", scopes: ORG, defaults: ADMIN_HR },
  "controltower.view": { label: "View the management control tower", group: "Reports", scopes: ORG, defaults: ADMIN_HR },
  "scheduler.manage": { label: "View and run scheduled jobs", group: "Reports", scopes: ON_OFF, defaults: ADMIN_ONLY },
  "audit.view": { label: "View audit log", group: "Reports", scopes: ON_OFF, defaults: ADMIN_ONLY },

  // Safety
  "safety.incidents.report": { label: "Report a safety incident or near miss", group: "Safety", scopes: SELF, defaults: SELF_SERVICE },
  "safety.incidents.view": { label: "View safety incidents", group: "Safety", scopes: ALL, defaults: VIEW_ALL_TEAM_OWN },
  "safety.incidents.manage": { label: "Investigate and close safety incidents", group: "Safety", scopes: ORG, defaults: ADMIN_HR },

  // Administration
  "org.manage": { label: "Manage departments, designations and holidays", group: "Administration", scopes: ON_OFF, defaults: ADMIN_HR },
  "plants.manage": { label: "Manage plants and locations", group: "Administration", scopes: ON_OFF, defaults: ADMIN_HR },
  "plants.access.manage": { label: "Assign users to plants", group: "Administration", scopes: ON_OFF, defaults: ADMIN_ONLY },
  "users.manage": { label: "Manage users and roles", group: "Administration", scopes: ON_OFF, defaults: ADMIN_ONLY },
  "settings.manage": { label: "Change company settings and rules", group: "Administration", scopes: ON_OFF, defaults: ADMIN_ONLY },
  "permissions.manage": { label: "Manage role permissions", group: "Administration", scopes: ON_OFF, defaults: ADMIN_ONLY, description: "Administrators always keep this (lock-out guard)" },
} as const satisfies Record<string, PermissionDef>;

export type Permission = keyof typeof CATALOGUE;
export const PERMISSIONS: Readonly<Record<Permission, PermissionDef>> = CATALOGUE;
export const PERMISSION_KEYS = Object.keys(CATALOGUE) as Permission[];

export function isPermission(value: string): value is Permission {
  return Object.prototype.hasOwnProperty.call(CATALOGUE, value);
}

/**
 * Cells a company may not change: an administrator always keeps
 * `permissions.manage`, so no override can lock every admin out of the matrix.
 */
export function isLocked(role: Role, permission: Permission): boolean {
  return role === "ADMIN" && permission === "permissions.manage";
}

/**
 * Scopes an override may set for this role and permission. Labour-provider
 * logins are an outside party: they can never be granted more than OWN.
 */
export function allowedScopes(role: Role, permission: Permission): PermissionScope[] {
  if (isLocked(role, permission)) return [PERMISSIONS[permission].defaults[role]];
  const scopes = PERMISSIONS[permission].scopes;
  return role === "CONTRACTOR" ? scopes.filter((scope) => RANK[scope] <= RANK.OWN) : [...scopes];
}

/** The built-in grant, ignoring company overrides. Unknown permissions get NONE. */
export function defaultScope(role: Role, permission: string): PermissionScope {
  return isPermission(permission) ? PERMISSIONS[permission].defaults[role] ?? "NONE" : "NONE";
}

/**
 * Pure resolution of one grant: the override when present and allowed, else
 * the default. Locked cells and disallowed stored values fall back to the
 * default so a bad row can never widen or lock out access.
 */
export function resolveScope(role: Role, permission: string, override?: PermissionScope | null): PermissionScope {
  if (!isPermission(permission)) return "NONE";
  if (!override || isLocked(role, permission)) return defaultScope(role, permission);
  return allowedScopes(role, permission).includes(override) ? override : defaultScope(role, permission);
}

type PermissionSession = { companyId: string; role: Role; sub?: string };

// Per-request cache: sessions come fresh from requireAuth on every request, so
// keying on the object caches one RolePermission read per request.
const overrideCache = new WeakMap<object, Promise<Map<string, PermissionScope>>>();

function overridesFor(session: PermissionSession) {
  let cached = overrideCache.get(session);
  if (!cached) {
    cached = db.rolePermission
      .findMany({ where: { companyId: session.companyId, role: session.role }, select: { permission: true, scope: true } })
      .then((rows) => new Map(rows.map((row) => [row.permission, row.scope])));
    cached.catch(() => overrideCache.delete(session));
    overrideCache.set(session, cached);
  }
  return cached;
}

/** The session's effective scope for a permission (company override, else default). */
export async function permissionScope(session: PermissionSession, permission: Permission): Promise<PermissionScope> {
  if (!isPermission(permission)) return "NONE";
  if (isLocked(session.role, permission)) return defaultScope(session.role, permission);
  return resolveScope(session.role, permission, (await overridesFor(session)).get(permission));
}

/**
 * Throw 403 unless the session holds `permission` with at least `minScope`
 * (default: anything above NONE). Returns the effective scope so the caller
 * can narrow its query (see `scopedEmployeeWhere` in plant-scope.ts).
 */
export async function requirePermission(session: PermissionSession, permission: Permission, minScope: PermissionScope = "OWN"): Promise<PermissionScope> {
  const scope = await permissionScope(session, permission);
  if (scope === "NONE" || !scopeAtLeast(scope, minScope)) {
    const { writeAudit } = await import("./audit");
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "ACCESS_DENIED", entity: "Permission", meta: { role: session.role, permission, scope, required: minScope } })
      .catch((error) => logError("audit", error, { action: "ACCESS_DENIED" }));
    throw new ApiError(403, "You do not have permission for this action");
  }
  return scope;
}
