const DEV_SECRET = "nupurhrms-dev-secret-change-in-production";
const MIN_LENGTH = 32;

/**
 * Key used to sign session JWTs, terminal challenges, punch slips and buddy
 * secrets.
 *
 * The development fallback is public in this repository, so it is only ever
 * used when NODE_ENV is `development` (`next dev`) or `test` (unit suite).
 * Production — and any deployment that names another NODE_ENV (staging,
 * preview, …) — must provide a unique SESSION_SECRET of at least 32
 * characters, otherwise startup fails fast instead of signing sessions that
 * anyone with the source could forge.
 */
export function sessionSecret(): Uint8Array {
  const value = process.env.SESSION_SECRET;
  const devOrTest = process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";
  if (devOrTest) return new TextEncoder().encode(value || DEV_SECRET);
  if (!value || value.length < MIN_LENGTH || value === DEV_SECRET) {
    const where = process.env.NODE_ENV === "production" ? "in production" : "outside development and test";
    throw new Error(`SESSION_SECRET must be set to a unique value of at least ${MIN_LENGTH} characters ${where}`);
  }
  return new TextEncoder().encode(value);
}
