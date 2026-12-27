/**
 * Rules shared by the employee routes. Not a route file: Next.js only treats
 * route.ts as an endpoint, so this module is private to src/app/api/employees.
 */
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { ApiError } from "@/lib/api";
import { SKILL_CATEGORIES } from "@/lib/statutory-rules";

export const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
export const UAN_RE = /^\d{12}$/;

// Messages name the field the way issueMessage labels it, so it does not
// prefix the label a second time. Empty strings stay allowed: the edit form
// sends "" for a field that was never filled.
export const panSchema = z.string().trim().toUpperCase().max(20)
  .refine((value) => value === "" || PAN_RE.test(value), "PAN number must look like ABCDE1234F");
export const ifscSchema = z.string().trim().toUpperCase().max(20)
  .refine((value) => value === "" || IFSC_RE.test(value), "Bank IFSC must look like HDFC0001234 (4 letters, 0, then 6 letters or digits)");
export const uanSchema = z.string().trim().max(30)
  .refine((value) => value === "" || UAN_RE.test(value), "UAN number must be 12 digits");
export const BANK_ACCOUNT_RE = /^\d{9,18}$/;
// Indian bank account numbers are 9 to 18 digits; spaces and dashes typed
// while copying from a passbook are dropped first.
export const bankAccountSchema = z.string().trim().max(50).transform((value) => value.replace(/[\s-]/g, ""))
  .refine((value) => value === "" || BANK_ACCOUNT_RE.test(value), "Bank account must be 9 to 18 digits");

const ageOn = (dateOfBirth: string, day: string) => {
  const years = Number(day.slice(0, 4)) - Number(dateOfBirth.slice(0, 4));
  return day.slice(5) < dateOfBirth.slice(5) ? years - 1 : years;
};

/**
 * Date of birth against the date of joining (both YYYY-MM-DD) and today in
 * the company time zone. Clearly impossible values are refused: a date in
 * the future, on or after the joining date, or before 1900. HRMS has no
 * company minimum-age rule, so a joiner under 18 is only warned about: the
 * law restricts employing children and adolescents, and HR must confirm the
 * employment is permitted.
 */
export function dateOfBirthCheck(dateOfBirth: string, dateOfJoining: string, today: string): { error?: string; warning?: string } {
  if (dateOfBirth > today) return { error: "Date of birth cannot be in the future" };
  if (dateOfBirth < "1900-01-01") return { error: "Date of birth is before 1900; check the year" };
  if (dateOfBirth >= dateOfJoining) return { error: "Date of birth must be before the date of joining" };
  const age = ageOn(dateOfBirth, dateOfJoining);
  if (age < 18) {
    return {
      warning: `This employee is ${age} on the date of joining (under 18). The law restricts the employment of children and adolescents `
        + "(in India, the Child and Adolescent Labour (Prohibition and Regulation) Act, 1986, and the Factories Act, 1948): confirm the work is permitted for their age.",
    };
  }
  return {};
}
/** Skill category the published MIN_WAGE rule is looked up by (DB CHECK holds the same list). */
export const skillCategorySchema = z.enum(SKILL_CATEGORIES, { error: `Skill category must be one of ${SKILL_CATEGORIES.join(", ")}` });

type Client = Pick<Prisma.TransactionClient, "employee">;

/**
 * A PAN or bank account belongs to one person: refuse one already on another
 * current (non-exited) employee of the same company.
 */
export async function assertUniqueIdentity(
  client: Client,
  companyId: string,
  excludeId: string | null,
  input: { panNumber?: string | null; bankAccount?: string | null },
) {
  const others = { companyId, status: { not: "EXITED" as const }, ...(excludeId ? { id: { not: excludeId } } : {}) };
  if (input.panNumber) {
    const clash = await client.employee.findFirst({
      where: { ...others, panNumber: { equals: input.panNumber } },
      select: { employeeCode: true },
    });
    if (clash) throw new ApiError(409, `This PAN is already recorded for employee ${clash.employeeCode}`);
  }
  if (input.bankAccount) {
    const clash = await client.employee.findFirst({
      where: { ...others, bankAccount: input.bankAccount },
      select: { employeeCode: true },
    });
    if (clash) throw new ApiError(409, `This bank account is already recorded for employee ${clash.employeeCode}`);
  }
}

const MAX_REPORTING_DEPTH = 100;

/**
 * The manager must be a current employee of the same company and must not
 * (directly or through their own managers) report to `employeeId`.
 * Pass employeeId = null for a new employee, who cannot be in a loop yet.
 */
export async function assertValidManager(client: Client, companyId: string, employeeId: string | null, managerId: string) {
  if (employeeId && managerId === employeeId) throw new ApiError(400, "An employee cannot report to themselves");
  const manager = await client.employee.findFirst({ where: { id: managerId, companyId }, select: { status: true, managerId: true } });
  if (!manager) throw new ApiError(400, "Referenced department, designation, location, manager, or shift does not belong to this company");
  if (manager.status === "EXITED") throw new ApiError(400, "The selected manager has exited; choose a current employee");
  if (!employeeId) return;
  const seen = new Set([managerId]);
  let cursor = manager.managerId;
  for (let hops = 0; cursor; hops++) {
    if (cursor === employeeId) throw new ApiError(400, "This would create a reporting loop: the selected manager already reports to this employee");
    if (seen.has(cursor)) return; // an older loop higher up that does not involve this employee
    if (hops >= MAX_REPORTING_DEPTH) throw new ApiError(400, "The reporting chain above this manager is too long to check");
    seen.add(cursor);
    const next = await client.employee.findFirst({ where: { id: cursor, companyId }, select: { managerId: true } });
    cursor = next?.managerId ?? null;
  }
}

/** Fields whose values never go into the audit log. */
const SENSITIVE = new Set(["baseSalary", "bankAccount", "bankIfsc", "panNumber", "uanNumber", "pfNumber", "esiNumber"]);

function normalise(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object" && "toNumber" in (value as object)) return String(Number(value));
  if (typeof value === "number") return String(value);
  return String(value);
}

function mask(value: string | null) {
  if (value === null) return null;
  return value.length <= 4 ? "****" : `****${value.slice(-4)}`;
}

/**
 * Before/after values of the fields that really changed. Salary is recorded
 * only as changed; bank and statutory numbers only by their last 4 characters.
 */
export function auditChanges(before: Record<string, unknown>, after: Record<string, unknown>, keys: string[]) {
  const changes: Record<string, { before?: string | null; after?: string | null; changed?: true }> = {};
  for (const key of keys) {
    const previous = normalise(before[key]);
    const next = normalise(after[key]);
    if (previous === next) continue;
    if (key === "baseSalary") changes[key] = { changed: true };
    else if (SENSITIVE.has(key)) changes[key] = { changed: true, before: mask(previous), after: mask(next) };
    else changes[key] = { before: previous, after: next };
  }
  return changes;
}

/** Pay, bank and statutory fields (and statutory applicability) a manager never receives. */
export const MANAGER_HIDDEN = [
  "baseSalary", "bankName", "bankAccount", "bankIfsc", "panNumber", "uanNumber", "pfNumber", "esiNumber",
  "pfApplicable", "epsEligible", "higherPensionOpted", "ptExempt", "salary",
] as const;

/**
 * An employee row as a manager may see it: no pay, bank or statutory fields,
 * and the plant as id and name only (no registrations or coordinates).
 */
export function stripForManager<T extends { location?: { id: string; name: string } | null }>(employee: T): Omit<T, (typeof MANAGER_HIDDEN)[number]> {
  const safe: Record<string, unknown> = { ...employee };
  for (const key of MANAGER_HIDDEN) delete safe[key];
  safe.location = employee.location ? { id: employee.location.id, name: employee.location.name } : null;
  return safe as Omit<T, (typeof MANAGER_HIDDEN)[number]>;
}

/** Names of sensitive fields that were given a value, for the creation audit. */
export function sensitiveFieldsSet(input: Record<string, unknown>) {
  return [...SENSITIVE].filter((key) => normalise(input[key]) !== null && !(key === "baseSalary" && Number(input[key]) === 0));
}
