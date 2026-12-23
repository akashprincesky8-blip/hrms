import { z } from "zod";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { performCheckIn, presenceTarget } from "@/lib/punch";
import { completeAuthentication } from "@/lib/webauthn";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";

const bodySchema = z
  .object({
    accuracy: z.number().nonnegative().optional(),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
    /**
     * Accepted for older clients but ignored: a signed-in phone cannot claim an
     * office device. Kiosk punches go through /api/punch with the device key.
     */
    deviceCode: z.string().trim().max(120).optional(),
    slip: z.string().max(600).optional(),
    evidence: z.unknown().optional(),
    passkey: z.unknown().optional(),
    /** Set only when an authorised operator verifies another employee. */
    employeeId: z.string().min(1).optional(),
  })
  .refine((v) => (v.lat === undefined) === (v.lng === undefined), "lat and lng must be supplied together");

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(undefined, { allowCodeSession: true });
  if (!session.employeeId) return jsonError("No employee profile linked to this account", 400);
  const body = bodySchema.safeParse(await req.json().catch(() => ({})));
  if (!body.success) return jsonError("Invalid coordinates");

  const target = body.data.employeeId && body.data.employeeId !== session.employeeId
    ? await presenceTarget(session.companyId, body.data.employeeId)
    : { id: session.employeeId };

  // A passkey assertion is verified once, here, and its result is attached to
  // the punch body. The challenge row is consumed so it cannot be replayed.
  let passkey: { verifiedAt: Date; credentialId: string; userVerified: boolean } | null = null;
  if (body.data.passkey) {
    const parsed = z.object({ response: z.unknown() }).safeParse(body.data.passkey);
    if (!parsed.success) return jsonError("Invalid fingerprint response");
    passkey = await completeAuthentication({
      request: req,
      userId: session.sub,
      companyId: session.companyId,
      response: parsed.data.response as AuthenticationResponseJSON,
    });
  }

  const { record, late, presence } = await performCheckIn(
    {
      companyId: session.companyId,
      employeeId: session.employeeId,
      userId: session.sub,
      role: session.role,
      name: session.name,
      operatorEmployeeId: session.employeeId,
      loginMethod: session.loginMethod ?? null,
    },
    target.id,
    {
      lat: body.data.lat,
      lng: body.data.lng,
      accuracy: body.data.accuracy,
      slip: body.data.slip,
      evidence: body.data.evidence,
      passkey,
    },
  );

  return Response.json({ record, late, presence });
});
