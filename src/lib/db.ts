import { Prisma, PrismaClient } from "@prisma/client";

/**
 * Interactive transactions default to READ COMMITTED, PostgreSQL's default and
 * what this code was written for: each statement sees rows other transactions
 * committed while this one waited on a lock ("lock, then read" patterns).
 * MySQL's own default, REPEATABLE READ, would pin a snapshot at the first read
 * and hide them. Transactions that ask for Serializable still get it.
 * Prisma's own limits (2 s to get a connection, 5 s to finish) turn a short
 * burst of load on a shared server into "server busy" errors, so ordinary
 * transactions get 5 s and 15 s; long jobs still pass their own limits.
 * Exported so test clients use the same defaults.
 */
export const PRISMA_TRANSACTION_OPTIONS = {
  isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
  maxWait: 5_000,
  timeout: 15_000,
} as const;

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const db =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
    transactionOptions: PRISMA_TRANSACTION_OPTIONS,
  });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = db;
