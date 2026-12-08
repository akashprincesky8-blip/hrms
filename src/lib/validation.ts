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
