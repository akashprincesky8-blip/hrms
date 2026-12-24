/**
 * The demo seed creates logins with published passwords (Admin@123, PIN 1234
 * and so on). It may only run against a database on this machine, unless an
 * operator explicitly opts in for a throwaway evaluation database.
 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** Why seeding must be refused, or null when it may run. Pure: tested directly. */
export function demoSeedRefusal(env: { DATABASE_URL?: string; ALLOW_DEMO_SEED?: string; [name: string]: string | undefined }): string | null {
  if (env.ALLOW_DEMO_SEED === "true") return null;
  const raw = env.DATABASE_URL?.trim();
  if (!raw) return "DATABASE_URL is not set.";
  let host: string;
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return "DATABASE_URL is not a valid URL.";
  }
  // A socket directory (?host=/var/run/postgresql) is local; any other
  // ?host= override points somewhere else and is judged like the URL host.
  const override = (() => {
    try { return new URL(raw).searchParams.get("host"); } catch { return null; }
  })();
  if (override) host = override.startsWith("/") ? "localhost" : override.toLowerCase();
  if (LOCAL_HOSTS.has(host)) return null;
  return `Refusing to seed demo data (known passwords) into the database at "${host}". ` +
    "The demo seed only runs against localhost / 127.0.0.1 / ::1. " +
    "Set ALLOW_DEMO_SEED=true only for a throwaway evaluation database.";
}
