/**
 * Structured server logging: one JSON object per line so log aggregators
 * (and `grep`) can parse scope/message/meta without a logging framework.
 */
export function logError(scope: string, error: unknown, meta?: Record<string, unknown>): void {
  const entry: Record<string, unknown> = {
    level: "error",
    time: new Date().toISOString(),
    scope,
    message: error instanceof Error ? error.message : String(error),
    ...(error instanceof Error && error.stack ? { stack: error.stack } : {}),
    ...(meta ?? {}),
  };
  console.error(JSON.stringify(entry));
}

export function logInfo(scope: string, message: string, meta?: Record<string, unknown>): void {
  console.log(JSON.stringify({ level: "info", time: new Date().toISOString(), scope, message, ...(meta ?? {}) }));
}
