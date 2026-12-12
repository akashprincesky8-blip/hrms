import { z } from "zod";
import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { completeRegistration, credentialCount, registrationOptions } from "@/lib/webauthn";
import type { RegistrationResponseJSON } from "@simplewebauthn/server";

/**
 * Passkey enrollment for device-bound verification.
 *
 * `GET`  → fresh registration options (challenge stored server-side).
 * `POST` → verify the browser's attestation and store the public key.
 * `DELETE` ?id= → revoke a lost device.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("Link an employee profile before enrolling a device", 400);
  const employee = await db.employee.findUnique({ where: { id: session.employeeId }, select: { firstName: true, lastName: true } });
  const options = await registrationOptions({
    request: req,
    userId: session.sub,
    userName: session.email,
    displayName: [employee?.firstName, employee?.lastName].filter(Boolean).join(" ") || session.name,
    companyId: session.companyId,
  });
  return Response.json({ options });
});

const body = z.object({ response: z.unknown(), label: z.string().trim().max(60).optional() });

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("Link an employee profile before enrolling a device", 400);
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Device response missing");
  const result = await completeRegistration({
    request: req,
    userId: session.sub,
    companyId: session.companyId,
    response: parsed.data.response as RegistrationResponseJSON,
    label: parsed.data.label,
  });
  return Response.json({ ok: true, credentialId: result.credentialId, count: await credentialCount(session.sub) });
});

export const DELETE = handle(async (req: Request) => {
  const session = await requireAuth();
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return jsonError("Choose the device to remove");
  const deleted = await db.webAuthnCredential.deleteMany({ where: { id, userId: session.sub } });
  if (!deleted.count) return jsonError("Device not found", 404);
  await db.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "PASSKEY_REMOVED", entity: "WebAuthnCredential", entityId: id } });
  return Response.json({ ok: true });
});
