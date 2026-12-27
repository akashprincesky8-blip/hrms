import { z } from "zod";
import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import type { PunchDevice } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError } from "@/lib/api";
import { getCompanySettings, distanceMeters, resolveShift } from "@/lib/attendance";
import { assertFreshCapture, identifyFace, resolveBiometricPolicy } from "@/lib/biometrics";
import { kioskPunchState, NoOpenCheckInError, performCheckIn, performCheckOut } from "@/lib/punch";
import { assertPunchSlipUsable, burnPunchSlip, issuePunchSlip, markPunchDeviceSeen } from "@/lib/presence";
import { inOvernightTail, minutesSinceMidnight, shiftWindow } from "@/lib/rules";
import { addCalendarDays, dateOnlyInTimeZone, todayISO } from "@/lib/utils";
import { authenticateKiosk, buddySecretValid, KIOSK_EMPLOYEE_LIMIT, KIOSK_ROSTER_LIMIT, signIdentity, verifyIdentity } from "@/lib/kiosk";
import { guardLimit, readBodyOrNull, reportBurst, type BurstInfo } from "@/lib/kiosk-guard";
import { sharedRateLimit } from "@/lib/ratelimit-server";
import { ChallengePurpose, completeAuthentication } from "@/lib/webauthn";
import { logInfo } from "@/lib/logger";

/**
 * Office-kiosk punch endpoint.
 *
 * The device authenticates with its own key (never a user session), so an
 * employee does not need to log in to punch. The device never holds face
 * templates: it posts the descriptor it captured, the server finds who it is
 * (1:N over the company's enrolled templates), and hands back a single-use
 * punch code. The punch itself needs that code, re-checks the face, applies
 * every attendance rule, and records which device and which verifying
 * employee produced it.
 *
 * `GET`  → employees enrolled for this device (names only; no records, no GPS).
 * `POST` → `{ identify | punch }`.
 */
export const GET = handle(async (req: Request) => {
  const device = await authenticateKiosk(req);
  const settings = await getCompanySettings(device.companyId);
  const [fetched, template, templateCount, fence] = await Promise.all([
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
    deviceFence(device),
    // Opening /clock counts as the phone being seen (Attendance devices page).
    markPunchDeviceSeen(device),
  ]);
  const employeesTruncated = fetched.length > KIOSK_EMPLOYEE_LIMIT;
  const employees = employeesTruncated ? fetched.slice(0, KIOSK_EMPLOYEE_LIMIT) : fetched;
  const rosterTruncated = templateCount > KIOSK_ROSTER_LIMIT;
  if (employeesTruncated || rosterTruncated) {
    logInfo("kiosk", "Kiosk lists truncated", { deviceId: device.id, companyId: device.companyId, templateCount, employeeLimit: KIOSK_EMPLOYEE_LIMIT, rosterLimit: KIOSK_ROSTER_LIMIT });
  }
  const policy = resolveBiometricPolicy(template?.biometricJson);
  return Response.json({
    device: { code: device.code, label: device.label, requireFace: device.requireFace, allowBuddy: device.allowBuddy, requiresLocation: !!fence, direction: device.direction },
    policy: { matchThreshold: policy.matchThreshold, minimumQuality: policy.minimumQuality, buddyPunch: policy.buddyPunch, passkeyRequired: policy.passkeyRequired },
    /** Names for the screen only; faces are matched on the server. */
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

const descriptor = z.array(z.number().min(-2).max(2)).length(128);
const identifySchema = z.object({
  action: z.literal("identify"),
  /** The face the camera captured; the server finds whose it is. */
  descriptor,
  quality: z.number().min(35).max(100),
  capturedAt: z.string().datetime(),
  /** Optional: the action the operator chose. Omitted = the server decides from the day's punches. */
  moment: z.enum(["IN", "OUT"]).optional(),
});
const punchSchema = z.object({
  action: z.literal("punch"),
  identity: z.string().min(10),
  /** Single-use punch code from `identify` (bound to this employee and moment). */
  slip: z.string().min(10).max(600),
  moment: z.enum(["IN", "OUT"]),
  evidence: z.unknown(),
  /** Optional passkey assertion minted by `/api/punch/passkey` (purpose KIOSK_PUNCH). */
  passkey: z.unknown().optional(),
  /** Optional buddy verification: the operator's own face. */
  operator: z.object({ code: z.string().trim().min(1), secret: z.string().min(6).max(200) }).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  accuracy: z.number().nonnegative().optional(),
  /** When the device took its position fix (required for a geofenced device). */
  locatedAt: z.string().datetime().optional(),
});

/** Kiosk JSON bodies are small: a descriptor, a passkey assertion and a few fields. */
const MAX_BODY_BYTES = 64 * 1024;
const MINUTE = 60_000;
/** Identify calls per device per minute (a queue at shift change fits easily). */
const KIOSK_IDENTIFY_PER_MINUTE = 40;
/** Unrecognised faces per device in 5 minutes before the device is paused. */
const KIOSK_NO_MATCH_PER_5_MIN = 15;
/** Kiosk identifications of one employee in 10 minutes. */
const KIOSK_EMPLOYEE_PER_10_MIN = 8;
/** A device position older than this is not "fresh". */
const KIOSK_LOCATION_MAX_AGE_MS = 2 * MINUTE;

/** The geofence a device must be inside: its own coordinates, else its plant's. */
async function deviceFence(device: PunchDevice): Promise<{ lat: number; lng: number; radius: number } | null> {
  if (device.latitude != null && device.longitude != null) return { lat: device.latitude, lng: device.longitude, radius: device.radius };
  if (!device.locationId) return null;
  const plant = await db.location.findFirst({ where: { id: device.locationId, companyId: device.companyId }, select: { geoLat: true, geoLng: true, geoFenceRadiusM: true } });
  return plant?.geoLat != null && plant.geoLng != null ? { lat: plant.geoLat, lng: plant.geoLng, radius: plant.geoFenceRadiusM } : null;
}

const burstFor = (device: PunchDevice, what: string, extra: Record<string, unknown> = {}): BurstInfo => ({
  companyId: device.companyId,
  action: "KIOSK_PUNCH_BURST",
  entity: "PunchDevice",
  entityId: device.id,
  meta: { device: device.code, what, ...extra },
  alertTitle: `Unusual punch activity on ${device.label}`,
  alertBody: `${device.code}: ${what}. Check the device and who is using it; the attempts are paused for a few minutes.`,
});

/**
 * A face phone registered as IN-only or OUT-only records only that punch:
 * one phone at the gate for check-in, another for check-out.
 */
function fixedMoment(device: PunchDevice): "IN" | "OUT" | null {
  return device.direction === "IN" || device.direction === "OUT" ? device.direction : null;
}

function wrongPhone(fixed: "IN" | "OUT"): string {
  return fixed === "IN"
    ? "This phone only records check-in. Use the check-out phone to check out."
    : "This phone only records check-out. Use the check-in phone to check in.";
}

/**
 * An OUT-only phone scanned by someone with no check-in today: until the
 * middle of their shift that is someone who has not checked in yet (wrong
 * phone), not a lost check-in, when the same office has a check-in phone.
 * Later in the day (or during last night's shift) it stays a missed-IN report.
 */
async function checkInPhoneFirst(device: PunchDevice, employeeId: string, timezone: string): Promise<boolean> {
  if (device.direction !== "OUT") return false;
  const inPhone = await db.punchDevice.findFirst({
    where: { companyId: device.companyId, isActive: true, direction: { in: ["IN", "BOTH"] }, locationId: device.locationId, id: { not: device.id } },
    select: { id: true },
  });
  if (!inPhone) return false;
  const now = new Date();
  const today = dateOnlyInTimeZone(now, timezone);
  const minute = minutesSinceMidnight(now, timezone);
  if (inOvernightTail(await resolveShift(device.companyId, employeeId, addCalendarDays(today, -1)), minute)) return false;
  const shift = await resolveShift(device.companyId, employeeId, today);
  if (!shift) return false;
  const win = shiftWindow(shift.startTime, shift.endTime, shift.breakMinutes);
  return minute < win.start + Math.round(win.scheduledMinutes / 2);
}

const CHECK_IN_FIRST = "No check-in today. Check in at the check-in phone first.";

/** This employee's punch state right now, by the same rules as /api/punch/status. */
async function serverPunchState(companyId: string, employeeId: string, timezone: string): Promise<{ moment: "IN" | "OUT"; checkedIn: boolean; checkedOut: boolean }> {
  const now = new Date();
  const today = dateOnlyInTimeZone(now, timezone);
  const yesterday = addCalendarDays(today, -1);
  const rows = await db.attendanceRecord.findMany({
    where: { companyId, employeeId, date: { in: [today, yesterday] } },
    select: { date: true, checkInAt: true, checkOutAt: true, shiftType: { select: { startTime: true, endTime: true } } },
  });
  const pick = (d: Date) => {
    const r = rows.find((row) => row.date.getTime() === d.getTime());
    return r ? { date: r.date, checkInAt: r.checkInAt, checkOutAt: r.checkOutAt, shift: r.shiftType } : null;
  };
  const state = kioskPunchState({ today: pick(today), yesterday: pick(yesterday) }, now, minutesSinceMidnight(now, timezone));
  const checkedIn = !!state?.checkedIn;
  const checkedOut = !!state?.checkedOut;
  return { moment: checkedIn && !checkedOut ? "OUT" : "IN", checkedIn, checkedOut };
}

export const POST = handle(async (req: Request) => {
  const device = await authenticateKiosk(req);
  const body = z.union([identifySchema, punchSchema]).safeParse(await readBodyOrNull(req, MAX_BODY_BYTES));
  if (!body.success) return jsonError("Invalid device request");
  const d = body.data;
  const settings = await getCompanySettings(device.companyId);

  if (d.action === "identify") {
    await guardLimit(`kiosk-identify:${device.id}`, KIOSK_IDENTIFY_PER_MINUTE, MINUTE, "Too many scans on this device. Wait a minute.",
      burstFor(device, `more than ${KIOSK_IDENTIFY_PER_MINUTE} face scans in a minute`));
    const noMatchKey = `kiosk-nomatch:${device.id}`;
    const noMatch = await sharedRateLimit(noMatchKey, KIOSK_NO_MATCH_PER_5_MIN, 5 * MINUTE, { consume: false });
    if (!noMatch.allowed) throw new ApiError(429, "Too many unrecognised faces on this device. Wait a few minutes or ask HR.");
    const policy = resolveBiometricPolicy(
      (await db.companySettings.findUnique({ where: { companyId: device.companyId }, select: { biometricJson: true } }))?.biometricJson,
    );
    assertFreshCapture(d, policy);
    // 1:N on the server. The device never sees a template and has no say in
    // the similarity: it only sent what its camera captured.
    const match = await identifyFace({ companyId: device.companyId, descriptor: d.descriptor, quality: d.quality, policy, stationId: device.code });
    if (!match) {
      const failed = await sharedRateLimit(noMatchKey, KIOSK_NO_MATCH_PER_5_MIN, 5 * MINUTE);
      if (!failed.allowed || failed.remaining === 0) {
        await reportBurst(noMatchKey, 5 * MINUTE, burstFor(device, `${KIOSK_NO_MATCH_PER_5_MIN} unrecognised faces in 5 minutes`));
      }
      throw new ApiError(403, "Face not recognised. Ask HR to enrol your face, or use the HR/Manager verify option.");
    }
    const employee = await db.employee.findFirst({
      where: { id: match.employeeId, companyId: device.companyId, status: { in: ["ACTIVE", "ON_LEAVE"] } },
      select: { id: true, firstName: true, lastName: true, employeeCode: true },
    });
    if (!employee) throw new ApiError(404, "Employee not found");
    await guardLimit(`kiosk-employee:${employee.id}`, KIOSK_EMPLOYEE_PER_10_MIN, 10 * MINUTE,
      "Too many punches for this employee in a few minutes. Wait, or ask HR.",
      { ...burstFor(device, `employee ${employee.employeeCode} scanned more than ${KIOSK_EMPLOYEE_PER_10_MIN} times in 10 minutes`, { employeeId: employee.id }), entity: "Employee", entityId: employee.id });
    const fixed = fixedMoment(device);
    if (fixed && d.moment && d.moment !== fixed) throw new ApiError(400, wrongPhone(fixed));
    const state = await serverPunchState(device.companyId, employee.id, settings.timezone);
    const name = `${employee.firstName} ${employee.lastName}`;
    // Turn a scan at the wrong phone away before a punch code is issued.
    if (fixed === "IN" && state.checkedIn) {
      throw new ApiError(409, state.checkedOut
        ? `${name} has already checked in and out today.`
        : `${name} is already checked in. Use the check-out phone to check out.`);
    }
    if (fixed === "OUT" && state.checkedIn && state.checkedOut) throw new ApiError(409, `${name} has already checked out today.`);
    if (fixed === "OUT" && !state.checkedIn && await checkInPhoneFirst(device, employee.id, settings.timezone)) {
      throw new ApiError(409, `${name}: ${CHECK_IN_FIRST}`);
    }
    const moment = fixed ?? d.moment ?? state.moment;
    // Server-issued, single-use, 2-minute code: the punch below is refused
    // without it, so a replayed request or a copied device key alone cannot
    // punch anyone.
    const slip = await issuePunchSlip({ companyId: device.companyId, employeeId: employee.id, purpose: "FACE_KIOSK", moment, deviceCode: device.code });
    return Response.json({
      identity: signIdentity({ deviceId: device.id, companyId: device.companyId, employeeId: employee.id, exp: Date.now() + 90_000 }),
      slip: slip.token,
      moment,
      templateId: match.templateId,
      similarity: match.similarity,
      employee: { id: employee.id, name: `${employee.firstName} ${employee.lastName}`, code: employee.employeeCode },
    });
  }

  const fixed = fixedMoment(device);
  if (fixed && d.moment !== fixed) throw new ApiError(400, wrongPhone(fixed));
  const payload = verifyIdentity(d.identity, device.id, device.companyId);
  if (!payload) throw new ApiError(400, "The scan expired. Look at the camera again.");
  const employee = await db.employee.findFirst({
    where: { id: payload.employeeId, companyId: device.companyId, status: { in: ["ACTIVE", "ON_LEAVE"] } },
    select: { id: true, firstName: true, lastName: true, employeeCode: true, userId: true },
  });
  if (!employee) throw new ApiError(404, "Employee is not active");
  // The single-use code from identify, checked before anything else (it is
  // consumed with the attendance write, or by a missed check-in report).
  await assertPunchSlipUsable({ companyId: device.companyId, employeeId: employee.id, moment: d.moment, token: d.slip, kiosk: true });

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

  // Kiosk geofence: the shared device's own fresh position, checked against
  // the device's registered coordinates (or its plant's). A device with a
  // fence must send a current fix; its registered coordinates are never
  // substituted for a missing one.
  const fence = await deviceFence(device);
  const coords: { lat?: number; lng?: number; accuracy?: number } = { lat: d.lat, lng: d.lng, accuracy: d.accuracy };
  if (fence) {
    if (d.lat === undefined || d.lng === undefined || !d.locatedAt) {
      throw new ApiError(400, "This office device needs its current location. Allow location access on the device and scan again.");
    }
    const locatedAt = new Date(d.locatedAt).getTime();
    if (!Number.isFinite(locatedAt) || Math.abs(Date.now() - locatedAt) > KIOSK_LOCATION_MAX_AGE_MS) {
      throw new ApiError(400, "The device location is out of date. Wait for a fresh location fix and scan again.");
    }
    const drift = distanceMeters(d.lat, d.lng, fence.lat, fence.lng);
    if (drift > Math.max(fence.radius, 50)) throw new ApiError(403, "This device is away from its registered office location");
  } else if ((d.lat === undefined) !== (d.lng === undefined)) {
    return jsonError("lat and lng must be supplied together");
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
    accuracy: coords.accuracy,
    // Authenticated by its device key above: the only way a punch is tagged FACE_KIOSK.
    device,
    // Mandatory for a device: consumed once, inside the punch transaction.
    slip: d.slip,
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
      // Not yet checked in (before mid-shift, with a check-in phone here): no HR report.
      if (await checkInPhoneFirst(device, employee.id, settings.timezone)) throw new ApiError(409, CHECK_IN_FIRST);
      // One report per code: a replayed request cannot flood HR.
      if (!(await burnPunchSlip(device.companyId, d.slip))) throw new ApiError(400, "This punch code was already used. Scan again.");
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
