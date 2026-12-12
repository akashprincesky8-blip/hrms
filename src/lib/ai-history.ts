/**
 * Signatures for AI assistant turns.
 *
 * The chat history is authored by the browser, so an assistant message in the
 * posted history is only trusted when it carries the HMAC the server attached
 * to its own reply. Without this, a client could fabricate "assistant" turns
 * to steer the model. The HMAC is domain-separated from session/slip/buddy
 * MACs so a signature can never be replayed as another proof.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { sessionSecret } from "./session-secret";

const DOMAIN = "nypun-ai-assistant:v1:";

/** Signature proving this exact assistant reply came from this server. */
export function signAssistantMessage(content: string): string {
  return createHmac("sha256", sessionSecret()).update(DOMAIN + content).digest("base64url");
}

/** Constant-time check of a reply signature; missing or forged sigs fail. */
export function verifyAssistantMessage(content: string, sig: string | undefined | null): boolean {
  if (!sig) return false;
  const expected = Buffer.from(signAssistantMessage(content));
  const given = Buffer.from(sig);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
