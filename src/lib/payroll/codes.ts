/**
 * Salary component codes treated as dearness allowance: counted with basic in
 * PF wages, gratuity and leave-encashment wages and the minimum-wage check.
 */
export const DA_LIKE_CODES: readonly string[] = ["DA", "VDA"];

export const isDaLike = (code: string | null | undefined): boolean => !!code && DA_LIKE_CODES.includes(code.toUpperCase());
