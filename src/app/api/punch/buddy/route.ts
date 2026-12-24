import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError } from "@/lib/api";
import { authenticateKiosk, buddySecret, KIOSK_ROLES } from "@/lib/kiosk";
import { descriptorDistance, resolveBiometricPolicy } from "@/lib/biometrics";
import { looksReplayed, storedVector } from "@/lib/face-match";
import { assertManagerTeam } from "@/lib/presence";
import { readBodyOrNull } from "@/lib/kiosk-guard";

/**
 * Buddy-punch helper for the shared office device.
 *
 * A buddy punch (employee A verified by HR/Manager B) is not a free pass: B
 * must be an authorised verifier, B's own face must match B's enrolled
 * template, and the resulting secret is bound to this device, this operator
 * and this exact employee. The kiosk attaches it to the punch; /api/punch
 * re-derives and checks it server-side.
 */
const schema = z.object({
  code: z.string().trim().min(1),
  /** Employee being verified, as identified by the kiosk's local match. */
  targetEmployeeId: z.string().min(1),
  descriptor: z.array(z.number().min(-2).max(2)).length(128),
  quality: z.number().min(35).max(100),
  capturedAt: z.string().datetime(),
});

const CLOCK_SKEW_MS = 3 * 60 * 1000;

export const POST = handle(async (req: Request) => {
  const device = await authenticateKiosk(req);
  if (!device.allowBuddy) throw new ApiError(403, "Buddy punches are disabled on this device");
  const parsed = schema.safeParse(await readBodyOrNull(req, 16 * 1024));
  if (!parsed.success) return jsonError("Invalid verification data");
  const d = parsed.data;

  const settings = await db.companySettings.findUnique({ where: { companyId: device.companyId }, select: { biometricJson: true } });
  const policy = resolveBiometricPolicy(settings?.biometricJson);
  if (!policy.buddyPunch) throw new ApiError(403, "The company policy does not allow a coworker to verify punches");

  const captured = new Date(d.capturedAt);
  if (Number.isNaN(captured.getTime()) || Math.abs(Date.now() - captured.getTime()) > CLOCK_SKEW_MS) {
    throw new ApiError(400, "The scan is stale. Look at the camera again.");
  }
  if (d.quality < policy.minimumQuality) {
    throw new ApiError(400, "Camera image is too unclear. Improve the lighting and retry.");
  }

  const target = await db.employee.findFirst({
    where: { id: d.targetEmployeeId, companyId: device.companyId, status: { in: ["ACTIVE", "ON_LEAVE"] } },
    select: { id: true },
  });
  if (!target) throw new ApiError(404, "Employee not found");

  const user = await db.user.findFirst({
    where: { companyId: device.companyId, isActive: true, employee: { employeeCode: d.code } },
    include: { employee: { select: { id: true, firstName: true, lastName: true } } },
  });
  if (!user?.employee) throw new ApiError(403, "Only an authorised employee can verify a coworker");
  if (!KIOSK_ROLES.includes(user.role as (typeof KIOSK_ROLES)[number])) {
    throw new ApiError(403, "Only HR, Admin or Manager can verify a coworker");
  }
  if (policy.supervisorIds.length && !policy.supervisorIds.includes(user.id)) {
    throw new ApiError(403, "This supervisor is not on the verifier list for buddy punches");
  }
  if (user.employee.id === target.id) throw new ApiError(400, "A coworker cannot verify their own punch");
  // Without an allowlist a manager verifies only their own team.
  if (!policy.supervisorIds.length && user.role === "MANAGER") await assertManagerTeam(device.companyId, user.employee.id, target.id);

  const template = await db.faceTemplate.findFirst({
    where: { companyId: device.companyId, employeeId: user.employee.id, status: "ACTIVE" },
  });
  const vector = storedVector(template?.vector);
  if (!template || !vector) throw new ApiError(403, "The verifying employee has no enrolled face. Ask HR to enroll it.");
  const distance = descriptorDistance(vector, d.descriptor);
  const similarity = Number((1 - distance).toFixed(4));
  if (looksReplayed(distance) || similarity < policy.matchThreshold) {
    await db.faceAttempt.create({
      data: {
        companyId: device.companyId,
        employeeId: user.employee.id,
        templateId: template.templateId,
        similarity,
        distance,
        quality: d.quality,
        outcome: looksReplayed(distance) ? "REPLAY_SUSPECTED" : "NO_MATCH",
        stationId: `verify:${device.code}`,
      },
    });
    if (looksReplayed(distance)) throw new ApiError(403, "This scan is a copy of a stored face, not a live capture. Look at the camera again.");
    throw new ApiError(403, `The verifying employee's face did not match (${(similarity * 100).toFixed(1)}%)`);
  }

  await db.$transaction([
    db.faceAttempt.create({
      data: {
        companyId: device.companyId,
        employeeId: user.employee.id,
        templateId: template.templateId,
        similarity,
        distance,
        quality: d.quality,
        outcome: "VERIFIED_OPERATOR",
        stationId: `verify:${device.code}`,
      },
    }),
    db.auditLog.create({
      data: {
        companyId: device.companyId,
        userId: user.id,
        action: "BUDDY_VERIFIED",
        entity: "Employee",
        entityId: target.id,
        metaJson: { device: device.code, similarity, operatorEmployeeId: user.employee.id },
      },
    }),
  ]).catch(() => undefined);

  return Response.json({
    operatorCode: d.code,
    operatorUserId: user.id,
    operatorName: `${user.employee.firstName} ${user.employee.lastName}`,
    secret: buddySecret(device.id, user.id, target.id),
    expiresIn: 120,
  });
});
