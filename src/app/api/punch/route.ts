import { z } from "zod";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError } from "@/lib/api";
import { getCompanySettings, distanceMeters } from "@/lib/attendance";
import { resolveBiometricPolicy } from "@/lib/biometrics";
import { performCheckIn, performCheckOut } from "@/lib/punch";
import { dateOnlyInTimeZone, todayISO } from "@/lib/utils";
import { authenticateDevice, buddySecretValid, signIdentity, verifyIdentity } from "@/lib/kiosk";
import { ChallengePurpose, completeAuthentication } from "@/lib/webauthn";

/**
 * Office-kiosk punch endpoint.
 *
 * The device authenticates with its own key (never a user session), so an
 * employee does not need to log in to punch. The server still verifies the
 * employee's face, applies every attendance rule, and records which device and
 * which verifying employee produced the punch.
 *
 * `GET`  → employees enrolled for this device (names only; no records, no GPS).
 * `POST` → `{ identify | punch }`.
 */
export const GET = handle(async (req: Request) => {
  const device = await authenticateDevice(req);
  const settings = await getCompanySettings(device.companyId);
  const [employees, template] = await Promise.all([
    db.employee.findMany({
      where: { companyId: device.companyId, status: { in: ["ACTIVE", "ON_LEAVE"] }, faceTemplates: { some: { status: "ACTIVE" } } },
      select: { id: true, employeeCode: true, firstName: true, lastName: true, department: { select: { name: true } } },
      orderBy: { firstName: "asc" },
      take: 1000,
    }),
    db.companySettings.findUnique({ where: { companyId: device.companyId }, select: { biometricJson: true } }),
  ]);
  const policy = resolveBiometricPolicy(template?.biometricJson);
  return Response.json({
    device: { code: device.code, label: device.label, requireFace: device.requireFace, allowBuddy: device.allowBuddy },
    policy: { matchThreshold: policy.matchThreshold, minimumQuality: policy.minimumQuality, buddyPunch: policy.buddyPunch, passkeyRequired: policy.passkeyRequired },
    /** Enrolled employees' faces are matched on the device engine in the browser. */
    employees: employees.map((e) => ({ id: e.id, code: e.employeeCode, name: `${e.firstName} ${e.lastName}`, department: e.department?.name ?? "" })),
    threshold: policy.matchThreshold,
    timezone: settings.timezone,
    today: dateOnlyInTimeZone(new Date(), settings.timezone).toISOString().slice(0, 10),
  });
});

const identifySchema = z.object({
  action: z.literal("identify"),
  /** Local match result: which employee's template the camera matched. */
  employeeId: z.string().min(1),
  similarity: z.number().min(0).max(1),
  quality: z.number().min(35).max(100),
});
const punchSchema = z.object({
  action: z.literal("punch"),
  identity: z.string().min(10),
  moment: z.enum(["IN", "OUT"]),
  evidence: z.unknown(),
  /** Optional passkey assertion minted by `/api/punch/passkey` (purpose KIOSK_PUNCH). */
  passkey: z.unknown().optional(),
  /** Optional buddy verification: the operator's own face. */
  operator: z.object({ code: z.string().trim().min(1), secret: z.string().min(6).max(200) }).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  accuracy: z.number().nonnegative().optional(),
});

export const POST = handle(async (req: Request) => {
  const device = await authenticateDevice(req);
  const body = z.union([identifySchema, punchSchema]).safeParse(await req.json().catch(() => null));
  if (!body.success) return jsonError("Invalid device request");
  const d = body.data;
  const settings = await getCompanySettings(device.companyId);

  if (d.action === "identify") {
    // The browser did the local match. This step only proves the device saw a
    // plausible match; the authoritative check happens on punch below.
    const employee = await db.employee.findFirst({
      where: { id: d.employeeId, companyId: device.companyId, status: { in: ["ACTIVE", "ON_LEAVE"] } },
      select: { id: true, firstName: true, lastName: true, employeeCode: true },
    });
    if (!employee) throw new ApiError(404, "Employee not found");
    if (d.similarity < 0.4) throw new ApiError(400, "Face match too weak. Retry the scan.");
    return Response.json({
      identity: signIdentity({ deviceId: device.id, companyId: device.companyId, employeeId: employee.id, exp: Date.now() + 90_000 }),
      employee: { id: employee.id, name: `${employee.firstName} ${employee.lastName}`, code: employee.employeeCode },
    });
  }

  const payload = verifyIdentity(d.identity, device.id, device.companyId);
  if (!payload) throw new ApiError(400, "The scan expired. Look at the camera again.");
  const employee = await db.employee.findFirst({
    where: { id: payload.employeeId, companyId: device.companyId, status: { in: ["ACTIVE", "ON_LEAVE"] } },
    select: { id: true, firstName: true, lastName: true, employeeCode: true, userId: true },
  });
  if (!employee) throw new ApiError(404, "Employee is not active");

  // When the company policy demands a passkey, the kiosk fetched options from
  // /api/punch/passkey (challenge purpose KIOSK_PUNCH) and the phone produced
  // this assertion; verify it here, before any attendance rule runs.
  let passkey: { verifiedAt: Date; credentialId: string; userVerified: boolean } | null = null;
  if (d.passkey !== undefined && d.passkey !== null) {
    if (!employee.userId) throw new ApiError(400, "This employee has no account for passkey verification");
    const assertion = z.object({ response: z.unknown() }).safeParse(d.passkey);
    if (!assertion.success) return jsonError("Invalid fingerprint response");
    passkey = await completeAuthentication({
      request: req,
      userId: employee.userId,
      companyId: device.companyId,
      response: assertion.data.response as AuthenticationResponseJSON,
      purpose: ChallengePurpose.kioskPunch,
    });
  }

  // Kiosk geofence: the shared device's own coordinates, not the employee phone.
  const coords = { lat: device.latitude ?? undefined, lng: device.longitude ?? undefined, accuracy: d.accuracy };
  if (device.latitude != null && device.longitude != null) {
    if (d.lat !== undefined && d.lng !== undefined) {
      const drift = distanceMeters(d.lat, d.lng, device.latitude, device.longitude);
      if (drift > Math.max(device.radius, 50)) throw new ApiError(403, "This device is away from its registered office location");
    }
    coords.lat = d.lat ?? device.latitude;
    coords.lng = d.lng ?? device.longitude;
  }

  let operatorEmployeeId: string | null = null;
  let operatorRole = "EMPLOYEE";
  if (d.operator) {
    if (!device.allowBuddy) throw new ApiError(403, "Buddy punches are disabled on this device");
    const operator = await db.user.findFirst({
      where: { companyId: device.companyId, isActive: true, employee: { employeeCode: d.operator.code } },
      include: { employee: { select: { id: true } } },
    });
    if (!operator?.employee || operator.role === "EMPLOYEE") throw new ApiError(403, "Only HR, Admin or Manager can verify a coworker");
    // A short-lived secret is issued by /api/punch/buddy after the operator
    // completes their own face check on this device.
    if (!buddySecretValid({ deviceId: device.id, operatorUserId: operator.id, targetEmployeeId: payload.employeeId, secret: d.operator.secret })) {
      throw new ApiError(403, "The verifying employee's check is missing or expired");
    }
    operatorEmployeeId = operator.employee.id;
    operatorRole = operator.role;
  }
  const actor = {
    companyId: device.companyId,
    employeeId: employee.id,
    userId: operatorEmployeeId
      ? (await db.employee.findUniqueOrThrow({ where: { id: operatorEmployeeId }, select: { userId: true } })).userId ?? "kiosk"
      : employee.userId ?? "kiosk",
    role: operatorRole,
    name: `${employee.firstName} ${employee.lastName}`,
    operatorEmployeeId,
  };
  const punchBody = {
    lat: coords.lat,
    lng: coords.lng,
    accuracy: d.accuracy,
    deviceCode: device.code,
    evidence: d.evidence,
    passkey,
  };
  try {
    if (d.moment === "IN") {
      const result = await performCheckIn(actor, employee.id, punchBody);
      return Response.json({ ok: true, moment: "IN", record: result.record, presence: result.presence, missedIn: false, today: todayISO(new Date(), settings.timezone) });
    }
    const result = await performCheckOut(actor, employee.id, punchBody);
    return Response.json({ ok: true, moment: "OUT", record: result.record, computed: result.computed, presence: result.presence, missedIn: false, today: todayISO(new Date(), settings.timezone) });
  } catch (error) {
    // A kiosk that was offline/closed earlier may find a punch missing. Never
    // invent hours: tell the operator and queue a review for HR instead.
    if (error instanceof ApiError && d.moment === "OUT" && error.status === 400) {
      await db.notification.create({
        data: {
          userId: (await db.user.findFirst({ where: { companyId: device.companyId, role: "HR", isActive: true }, select: { id: true } }))?.id ?? (await db.user.findFirstOrThrow({ where: { companyId: device.companyId, role: "ADMIN", isActive: true }, select: { id: true } })).id,
          title: "Missing punch reported from office device",
          body: `${employee.employeeCode} checked out on ${device.label} without a recorded check-in. Review attendance.`,
          link: "/attendance",
          type: "ATTENDANCE",
        },
      }).catch(() => undefined);
      return Response.json({ ok: true, moment: "OUT", missedIn: true, message: "No check-in was recorded today. HR has been notified to review." });
    }
    throw error;
  }
});
