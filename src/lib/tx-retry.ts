import { Prisma } from "@prisma/client";

/**
 * Retry a short Serializable/RepeatableRead transaction a few times when
 * PostgreSQL reports a serialization failure or deadlock (Prisma P2034).
 * Only wrap work that is safe to re-run from scratch: the callback must
 * re-read everything it needs inside the transaction.
 */
export async function withTxRetry<T>(run: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const retryable = error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034";
      if (!retryable || attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt + Math.floor(Math.random() * 50)));
    }
  }
}
