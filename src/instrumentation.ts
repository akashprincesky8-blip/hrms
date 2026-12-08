import { sessionSecret } from "@/lib/session-secret";

/** Validate security-critical runtime configuration before serving requests. */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") sessionSecret();
}
