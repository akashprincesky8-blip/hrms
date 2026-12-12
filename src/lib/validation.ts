import { z } from "zod";
import { DATE_ONLY_RE, MONTH_RE, parseDateOnly } from "./utils";

export const monthSchema = z.string().regex(MONTH_RE, "Month must be in YYYY-MM format");
export const dateOnlySchema = z.string().regex(DATE_ONLY_RE, "Date must be in YYYY-MM-DD format").refine(
  (value) => parseDateOnly(value) !== null,
  "Date is not valid",
);

export function validMonth(value: string): boolean {
  return monthSchema.safeParse(value).success;
}

/**
 * Parse ?page=&pageSize= with bounds. Returns null for invalid values so
 * routes can answer 400 instead of falling through to Prisma errors.
 */
export function parsePagination(
  url: URL,
  opts: { defaultPageSize: number; maxPageSize: number }
): { page: number; pageSize: number; skip: number; take: number } | null {
  const pageRaw = url.searchParams.get("page");
  const sizeRaw = url.searchParams.get("pageSize");
  const page = pageRaw === null ? 1 : Number(pageRaw);
  const pageSize = sizeRaw === null ? opts.defaultPageSize : Number(sizeRaw);
  if (
    !Number.isInteger(page) || page < 1 ||
    !Number.isInteger(pageSize) || pageSize < 1 || pageSize > opts.maxPageSize
  ) {
    return null;
  }
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}

export function paginationMeta(total: number, page: number, pageSize: number) {
  return { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

/** "dateOfJoining" -> "Date of joining", "gstin" -> "GSTIN" */
function fieldLabel(key: string): string {
  const special: Record<string, string> = { gstin: "GSTIN", pan: "PAN", ifsc: "IFSC", hsn: "HSN/SAC", hsnSac: "HSN/SAC", url: "URL", id: "ID" };
  if (special[key]) return special[key];
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase().trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * First validation problem as a sentence a user can act on. Zod's default
 * messages ("Invalid input: expected string, received undefined") do not
 * say which field is wrong, so the field name is added.
 */
export function issueMessage(error: { issues: ReadonlyArray<{ code: string; path: ReadonlyArray<PropertyKey>; message: string; input?: unknown; minimum?: unknown; origin?: string }> }, fallback: string): string {
  const issue = error.issues[0];
  if (!issue) return fallback;
  const key = [...issue.path].reverse().find((part) => typeof part === "string") as string | undefined;
  if (!key) return issue.message || fallback;
  const label = fieldLabel(key);
  // zod omits `input` unless reportInput is set, so also read the message
  if (issue.code === "invalid_type" && (/received undefined/.test(issue.message) || ("input" in issue && issue.input === undefined))) return `${label} is required`;
  // an empty string against .min(1)
  if (issue.code === "too_small" && issue.origin === "string" && Number(issue.minimum) === 1 && /expected string to have >=1 characters/.test(issue.message)) return `${label} is required`;
  if (issue.message.toLowerCase().includes(label.toLowerCase())) return issue.message;
  return `${label}: ${issue.message}`;
}
