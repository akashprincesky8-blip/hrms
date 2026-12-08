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
