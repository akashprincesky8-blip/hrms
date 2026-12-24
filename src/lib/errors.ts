export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** MySQL server error numbers the app reacts to. */
export const MYSQL = {
  /** SIGNAL SQLSTATE '45000' from a guard trigger (prisma/migrations/*_mysql_guards). */
  SIGNAL: 1644,
  DUPLICATE_KEY: 1062,
  /** Cannot delete or update a parent row: a foreign key constraint fails. */
  ROW_IS_REFERENCED: 1451,
  /** Cannot add or update a child row: a foreign key constraint fails. */
  NO_REFERENCED_ROW: 1452,
  CHECK_VIOLATED: 3819,
  DATA_TOO_LONG: 1406,
  LOCK_WAIT_TIMEOUT: 1205,
  DEADLOCK: 1213,
} as const;

type ErrorLike = { code?: unknown; errno?: unknown; message?: unknown; meta?: { code?: unknown; message?: unknown } };

/**
 * The MySQL error number behind a database failure, however it reached us:
 * - Prisma raw queries (P2010): `meta.code` "1644", `meta.message` the server text;
 * - Prisma model queries the engine does not classify (PrismaClientUnknownRequestError):
 *   only the message, "... MysqlError { code: 1644, message: \"...\", state: \"45000\" } ...";
 * - Prisma's "Raw query failed. Code: `1213`" text;
 * - mysql2 driver errors: `errno` 1644.
 * Returns undefined when none is present.
 */
export function mysqlErrorNumber(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const e = error as ErrorLike;
  if (typeof e.errno === "number" && Number.isInteger(e.errno)) return e.errno;
  const metaCode = e.meta?.code;
  if ((typeof metaCode === "string" || typeof metaCode === "number") && /^\d{4,5}$/.test(String(metaCode))) return Number(metaCode);
  const message = [e.message, e.meta?.message].filter((m) => typeof m === "string").join("\n");
  const found = /MysqlError \{ code: (\d{4,5})\b/.exec(message) ?? /Raw query failed\. Code: `(\d{4,5})`/.exec(message);
  return found ? Number(found[1]) : undefined;
}

/**
 * The MySQL server's own error text (e.g. a trigger's SIGNAL message) when the
 * error carries one: P2010 `meta.message`, mysql2 `sqlMessage`, or the
 * `MysqlError { code: N, message: "..." }` part of an unclassified Prisma
 * error. Matching on this rather than on the whole Prisma message avoids
 * false hits on the source code frame Prisma prints around the failing call.
 */
export function mysqlServerMessage(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const e = error as ErrorLike & { sqlMessage?: unknown };
  if (typeof e.meta?.message === "string") return e.meta.message;
  if (typeof e.sqlMessage === "string") return e.sqlMessage;
  if (typeof e.message !== "string") return undefined;
  const found = /MysqlError \{ code: \d+, message: "((?:[^"\\]|\\.)*)"/.exec(e.message);
  if (!found) return undefined;
  try {
    return JSON.parse(`"${found[1]}"`) as string;
  } catch {
    return found[1];
  }
}

/**
 * True for failures that a short transaction may simply run again: Prisma's
 * write-conflict/deadlock error (P2034) and MySQL deadlock (1213) or lock wait
 * timeout (1205) in whatever shape Prisma surfaces them.
 */
export function isRetryableTxError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ((error as { code?: unknown }).code === "P2034") return true;
  const errno = mysqlErrorNumber(error);
  return errno === MYSQL.DEADLOCK || errno === MYSQL.LOCK_WAIT_TIMEOUT;
}
