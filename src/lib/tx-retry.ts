import { isRetryableTxError } from "./errors";

/**
 * Retry a short Serializable/RepeatableRead transaction a few times when MySQL
 * reports a deadlock (1213) or lock wait timeout (1205). Prisma surfaces these
 * as P2034 (write conflict / deadlock), as a raw-query P2010 with
 * meta.code "1213" / "1205", or as an unclassified error whose message carries
 * the MySQL code; all of them are retried.
 * Only wrap work that is safe to re-run from scratch: the callback must
 * re-read everything it needs inside the transaction.
 */
export async function withTxRetry<T>(run: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!isRetryableTxError(error) || attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt + Math.floor(Math.random() * 50)));
    }
  }
}
