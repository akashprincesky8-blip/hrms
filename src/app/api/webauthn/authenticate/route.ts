import { handle, jsonError, requireAuth } from "@/lib/api";
import { authenticationOptions } from "@/lib/webauthn";

/**
 * GET /api/webauthn/authenticate — a fresh AUTHENTICATE challenge for punching
 * with this account's passkey (own phone fingerprint/face unlock).
 *
 * The assertion itself is verified inside the check-in/check-out routes with
 * challenge purpose AUTHENTICATE, so a punch assertion can never satisfy the
 * kiosk's KIOSK_PUNCH purpose (or the reverse). Only a signed-in password
 * session may mint one: the shared terminal is exempt from the passkey
 * requirement because its code+PIN sign-in already is a second factor.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("Link an employee profile before using a passkey", 400);
  const options = await authenticationOptions({ request: req, userId: session.sub, companyId: session.companyId });
  return Response.json({ options });
});
