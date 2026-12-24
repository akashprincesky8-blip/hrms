/**
 * Vitest global setup/teardown: a safety net that drops `hrms_t_*` test
 * databases older than an hour (left behind by crashed or killed runs). Each
 * suite drops its own database in afterAll; this only sweeps leftovers. Only
 * the `hrms_t_` prefix is ever touched. A missing MySQL server is not an
 * error here (pure unit-test runs don't need one).
 */
import { dropStaleTestDatabases } from "./test-db";

const MAX_AGE_MS = 60 * 60 * 1000;

async function sweep(when: string) {
  try {
    const dropped = await dropStaleTestDatabases(MAX_AGE_MS);
    if (dropped.length) console.log(`[test-db] ${when}: dropped ${dropped.length} stale test database(s): ${dropped.join(", ")}`);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== "ECONNREFUSED" && code !== "ER_ACCESS_DENIED_ERROR") console.warn(`[test-db] ${when}: stale database sweep skipped: ${(error as Error).message}`);
  }
}

export default async function setup() {
  await sweep("setup");
  return async () => { await sweep("teardown"); };
}
