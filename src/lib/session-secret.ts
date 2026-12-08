const DEV_SECRET = "nupurhrms-dev-secret-change-in-production";

export function sessionSecret(): Uint8Array {
  const value = process.env.SESSION_SECRET;
  if (process.env.NODE_ENV === "production" && (!value || value.length < 32 || value === DEV_SECRET)) {
    throw new Error("SESSION_SECRET must be set to a unique value of at least 32 characters in production");
  }
  return new TextEncoder().encode(value || DEV_SECRET);
}
