import { z } from "zod";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError } from "@/lib/api";
import { getCompanySettings, distanceMeters } from "@/lib/attendance";
import { resolveBiometricPolicy } from "@/lib/biometrics";
import { NoOpenCheckInError, performCheckIn, performCheckOut } from "@/lib/punch";
import { dateOnlyInTimeZone, todayISO } from "@/lib/utils";
import { authenticateDevice, buddySecretValid, KIOSK_EMPLOYEE_LIMIT, KIOSK_ROSTER_LIMIT, signIdentity, verifyIdentity } from "@/lib/kiosk";
import { ChallengePurpose, completeAuthentication } from "@/lib/webauthn";
import { logInfo } from "@/lib/logger";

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
  const [fetched, template, templateCount] = await Promise.all([
    db.employee.findMany({
      where: { companyId: device.companyId, status: { in: ["ACTIVE", "ON_LEAVE"] }, faceTemplates: { some: { status: "ACTIVE" } } },
      select: { id: true, employeeCode: true, firstName: true, lastName: true, department: { select: { name: true } } },
      orderBy: { firstName: "asc" },
      // One extra row tells us the list was cut, without an unbounded read.
      take: KIOSK_EMPLOYEE_LIMIT + 1,
    }),
    db.companySettings.findUnique({ where: { companyId: device.companyId }, select: { biometricJson: true } }),
    db.faceTemplate.count({
      where: { companyId: device.companyId, status: "ACTIVE", employee: { status: { in: ["ACTIVE", "ON_LEAVE"] } } },
    }),
  ]);
  const employeesTruncated = fetched.length > KIOSK_EMPLOYEE_LIMIT;
  const employees = employeesTruncated ? fetched.slice(0, KIOSK_EMPLOYEE_LIMIT) : fetched;
  const rosterTruncated = templateCount > KIOSK_ROSTER_LIMIT;
  if (employeesTruncated || rosterTruncated) {
    logInfo("kiosk", "Kiosk lists truncated", { deviceId: device.id, companyId: device.companyId, templateCount, employeeLimit: KIOSK_EMPLOYEE_LIMIT, rosterLimit: KIOSK_ROSTER_LIMIT });
  }
  const policy = resolveBiometricPolicy(template?.biometricJson);
  return Response.json({
    device: { code: device.code, label: device.label, requireFace: device.requireFace, allowBuddy: device.allowBuddy },
    policy: { matchThreshold: policy.matchThreshold, minimumQuality: policy.minimumQuality, buddyPunch: policy.buddyPunch, passkeyRequired: policy.passkeyRequired },
    /** Enrolled employees' faces are matched on the device engine in the browser. */
    employees: employees.map((e) => ({ id: e.id, code: e.employeeCode, name: `${e.firstName} ${e.lastName}`, department: e.department?.name ?? "" })),
    /** True when more people are enrolled than this device downloads. */
    employeesTruncated,
    rosterTruncated,
    enrolledFaces: templateCount,
    rosterLimit: KIOSK_ROSTER_LIMIT,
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
  let operatorUserId: string | null = null;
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
    operatorUserId = operator.id;
    operatorRole = operator.role;
  }
  const actor = {
    companyId: device.companyId,
    employeeId: employee.id,
    // For a buddy punch this is the verifier's User id, which is what the
    // supervisor allowlist (policy.supervisorIds) is checked against.
    userId: operatorUserId ?? employee.userId ?? "kiosk",
    role: operatorRole,
    name: `${employee.firstName} ${employee.lastName}`,
    operatorEmployeeId,
  };
  const punchBody = {
    lat: coords.lat,
    lng: coords.lng,
    accuracy: d.accuracy,
    // Authenticated by its device key above: the only way a punch is tagged FACE_KIOSK.
    device,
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
    // invent hours: tell the operator and queue a review for HR instead. Only
    // the genuine "nothing to close" case qualifies — a bad/stale face scan,
    // low quality, a check-in too old to close, a geofence or payroll lock
    // error is returned to the kiosk as an error like any other.
    if (error instanceof NoOpenCheckInError && d.moment === "OUT") {
      await reportMissedCheckIn({ device, employee, actorUserId: actor.userId, timezone: settings.timezone, attemptedOutAt: new Date() });
      return Response.json({ ok: true, moment: "OUT", missedIn: true, message: "No check-in was recorded today. HR has been notified to review." });
    }
    throw error;
  }
});

/**
 * Keep the attempted checkout so HR can regularize it: an audit row with the
 * exact OUT time (the attendance record itself is not invented) and a
 * notification to HR (or Admin when the company has no HR user).
 */
async function reportMissedCheckIn(input: {
  device: { id: string; code: string; label: string; companyId: string };
  employee: { id: string; employeeCode: string; firstName: string; lastName: string };
  actorUserId: string;
  timezone: string;
  attemptedOutAt: Date;
}) {
  const { device, employee, attemptedOutAt } = input;
  const companyId = device.companyId;
  const localDate = todayISO(attemptedOutAt, input.timezone);
  const localTime = new Intl.DateTimeFormat("en-IN", { timeZone: input.timezone, hour: "2-digit", minute: "2-digit", hour12: true }).format(attemptedOutAt);
  try {
    const audit = await db.auditLog.create({
      data: {
        companyId,
        userId: input.actorUserId === "kiosk" ? null : input.actorUserId,
        action: "ATTENDANCE_MISSED_CHECK_IN",
        entity: "Employee",
        entityId: employee.id,
        metaJson: {
          attemptedOutAt: attemptedOutAt.toISOString(),
          localDate,
          localTime,
          device: device.code,
          deviceId: device.id,
          source: "FACE_KIOSK",
        },
      },
    });
    const recipient =
      (await db.user.findFirst({ where: { companyId, role: "HR", isActive: true }, select: { id: true }, orderBy: { createdAt: "asc" } })) ??
      (await db.user.findFirst({ where: { companyId, role: "ADMIN", isActive: true }, select: { id: true }, orderBy: { createdAt: "asc" } }));
    if (!recipient) {
      logInfo("kiosk", "Missed check-in has no HR/Admin recipient", { companyId, employeeId: employee.id, auditId: audit.id });
      return;
    }
    await db.notification.create({
      data: {
        userId: recipient.id,
        title: "Missing punch reported from office device",
        body: `${employee.employeeCode} (${employee.firstName} ${employee.lastName}) checked out on ${device.label} at ${localTime} on ${localDate} without a recorded check-in. Regularize the day with this OUT time.`,
        link: "/attendance",
        type: "ATTENDANCE",
      },
    });
  } catch (error) {
    // The worker has already been told HR will review; never fail the scan
    // because the review queue could not be written.
    logInfo("kiosk", "Could not record missed check-in", { companyId, employeeId: employee.id, error: error instanceof Error ? error.message : String(error) });
  }
}
