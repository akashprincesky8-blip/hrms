import { Prisma, PrismaClient } from "@prisma/client";

/**
 * Interactive transactions default to READ COMMITTED, PostgreSQL's default and
 * what this code was written for: each statement sees rows other transactions
 * committed while this one waited on a lock ("lock, then read" patterns).
 * MySQL's own default, REPEATABLE READ, would pin a snapshot at the first read
 * and hide them. Transactions that ask for Serializable still get it.
 * Exported so test clients use the same defaults.
 */
export const PRISMA_TRANSACTION_OPTIONS = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted } as const;

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const db =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
    transactionOptions: PRISMA_TRANSACTION_OPTIONS,
  });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = db;
