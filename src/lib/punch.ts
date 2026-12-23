/**
 * Shared punch pipeline used by the employee PWA, the office face kiosk and
 * HR/Admin presence verification. Keeping one implementation prevents the
 * kiosk from bypassing geofence, payroll-lock, leave, gate-pass or presence
 * rules that the mobile punch already enforces.
 */
import { db } from "./db";
import { ApiError } from "./errors";
import {
  assignedSite,
  checkAssignedSite,
  checkPunchGeoFence,
  computePunchPair,
  getCompanySettings,
  isDateInLockedPayroll,
  isHoliday,
  isWeekOffFor,
  PAYROLL_LOCKED_MESSAGE,
  resolveShift,
} from "./attendance";
import {
  computeLateArrival,
  graceMinutesForShift,
  inOvernightTail,
  minutesSinceMidnight,
  parseHHMM,
  shiftWindow,
} from "./rules";
import { addCalendarDays, dateOnlyInTimeZone, monthStart } from "./utils";
import { resolveBiometricPolicy } from "./biometrics";
import { consumePunchSlip, markPunchDeviceSeen, verifyPresence } from "./presence";
import { recordAppPunch } from "./punch-log";
import type { Prisma, PunchDevice } from "@prisma/client";

export interface PunchBody {
  lat?: number;
  lng?: number;
  accuracy?: number;
  /**
   * The office device, only ever set by a route that authenticated it by its
   * device key (`authenticateDevice`). A signed-in phone cannot name a device:
   * a client-supplied code would let a mobile punch be tagged FACE_KIOSK.
   */
  device?: PunchDevice | null;
  slip?: string;
  evidence?: unknown;
  /** Server-verified WebAuthn assertion, attached by the route. */
  passkey?: { verifiedAt: Date; credentialId: string; userVerified: boolean } | null;
}

interface Actor {
  companyId: string;
  employeeId: string;
  userId: string;
  role: string;
  name: string;
  /** The signed-in user's own employee, when HR/Admin verifies a coworker. */
  operatorEmployeeId?: string | null;
  /** How the caller authenticated; a terminal code session is passkey-exempt. */
  loginMethod?: "password" | "code" | null;
}

async function presenceGate(input: {
  actor: Actor;
  targetEmployeeId: string;
  body: PunchBody;
}) {
  const { actor, targetEmployeeId, body } = input;
  const settings = await getCompanySettings(actor.companyId);
  const policy = resolveBiometricPolicy(
    (await db.companySettings.findUnique({ where: { companyId: actor.companyId }, select: { biometricJson: true } }))?.biometricJson,
  );
  const device = body.device && body.device.companyId === actor.companyId && body.device.isActive ? body.device : null;
  if (body.device && !device) throw new ApiError(403, "This office device is not registered. Ask HR to register it.");
  if (device) await markPunchDeviceSeen(device);
  if (device && actor.employeeId !== targetEmployeeId && !device.allowBuddy && !policy.buddyPunch) {
    throw new ApiError(403, "This office device only accepts the signed-in employee's own punch");
  }
  const presence = await verifyPresence({
    companyId: actor.companyId,
    employeeId: targetEmployeeId,
    operatorEmployeeId: actor.operatorEmployeeId ?? null,
    // Buddy verifier allowlist (`policy.supervisorIds`) holds User ids.
    operatorUserId: actor.userId,
    operatorRole: actor.role,
    policy,
    evidence: body.evidence,
    passkey: body.passkey ?? null,
    deviceCode: device?.code ?? null,
    deviceRequiresFace: device?.requireFace,
    loginMethod: actor.loginMethod ?? null,
  });
  if (device && device.requireFace && presence.method !== "FACE" && presence.method !== "PASSKEY") {
    throw new ApiError(403, "This office device needs a face scan or fingerprint");
  }
  return { presence, device, settings };
}

export async function performCheckIn(actor: Actor, targetEmployeeId: string, body: PunchBody) {
  const { presence, device, settings } = await presenceGate({ actor, targetEmployeeId, body });
  const now = new Date();
  const today = dateOnlyInTimeZone(now, settings.timezone);
  const yesterday = addCalendarDays(today, -1);
  const prior = await resolveShift(actor.companyId, targetEmployeeId, yesterday);
  const overnight = inOvernightTail(prior, minutesSinceMidnight(now, settings.timezone));
  const dateOnly = overnight ? yesterday : today;
  if (await isDateInLockedPayroll(actor.companyId, dateOnly)) throw new ApiError(409, PAYROLL_LOCKED_MESSAGE);

  const existing = await db.attendanceRecord.findUnique({
    where: { employeeId_date: { employeeId: targetEmployeeId, date: dateOnly } },
  });
  if (existing?.checkInAt) throw new ApiError(409, "You have already checked in today");
  if (existing?.status === "ON_LEAVE") {
    throw new ApiError(409, "Approved leave exists for today. Ask HR to cancel the leave before checking in.");
  }

  const site = await assignedSite(actor.companyId, targetEmployeeId, dateOnly);
  const siteCheck = site ? checkAssignedSite(site, actor.companyId, body, false) : null;
  const geo = siteCheck ?? (await checkPunchGeoFence(actor.companyId, targetEmployeeId, body.lat, body.lng, settings.enforceGeoFence, body.accuracy));
  if (!geo.allowed) {
    await db.auditLog.create({
      data: {
        companyId: actor.companyId,
        userId: actor.userId,
        action: "GEOFENCE_DENIED",
        entity: "Employee",
        entityId: targetEmployeeId,
        metaJson: { assignmentId: site?.id ?? null, event: "in", reason: geo.error ?? "Outside location", accuracy: body.accuracy ?? null, device: device?.code ?? null },
      },
    });
    throw new ApiError(403, geo.error || "Punch is outside the permitted location");
  }

  const shift = overnight ? prior : await resolveShift(actor.companyId, targetEmployeeId, dateOnly);
  // Employee-aware: plant holidays and rotation week-offs apply too.
  const holiday = await isHoliday(actor.companyId, dateOnly, targetEmployeeId);
  const lateCount = await db.attendanceRecord.count({
    where: { employeeId: targetEmployeeId, companyId: actor.companyId, status: "LATE", date: { gte: monthStart(dateOnly.toISOString().slice(0, 7)), lt: dateOnly } },
  });
  // Work on a week-off or holiday has no shift start to be late for.
  const weekOff = !holiday && await isWeekOffFor(actor.companyId, targetEmployeeId, dateOnly, settings.weekOffDay, shift);
  let late = { lateMinutes: 0, isLate: false, isEscalation: false, effectiveLateMinutes: 0 };
  if (shift && !holiday && !weekOff) {
    const win = shiftWindow(shift.startTime, shift.endTime, shift.breakMinutes);
    late = computeLateArrival(parseHHMM(shift.startTime), now, {
      ...settings.lateRules,
      graceMinutes: graceMinutesForShift(shift.graceMinutes, settings.lateRules.graceMinutes),
    }, lateCount, settings.timezone, win.end);
  }
  const notes = [geo.note, presence.note, late.isEscalation ? `Late-mark escalation: ${lateCount + 1} this month` : null].filter(Boolean).join("; ") || null;

  const record = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Employee" WHERE id=${targetEmployeeId} AND "companyId"=${actor.companyId} FOR UPDATE`;
    const slip = await consumePunchSlip(tx, { companyId: actor.companyId, employeeId: targetEmployeeId, moment: "IN", token: body.slip });
    const current = await tx.siteAssignment.findUnique({ where: { employeeId_date: { employeeId: targetEmployeeId, date: dateOnly } } });
    if (current?.id !== site?.id) throw new ApiError(409, "Site assignment changed; retry your punch");
    const open = await tx.attendanceRecord.findFirst({
      where: { companyId: actor.companyId, employeeId: targetEmployeeId, checkInAt: { not: null }, checkOutAt: null },
    });
    if (open) throw new ApiError(409, "Previous check-in still open. Check out or request a correction first.");
    await tx.attendanceRecord.createMany({
      data: [{ companyId: actor.companyId, employeeId: targetEmployeeId, date: dateOnly, shiftTypeId: shift?.id }],
      skipDuplicates: true,
    });
    const claimed = await tx.attendanceRecord.updateMany({
      where: { employeeId: targetEmployeeId, date: dateOnly, checkInAt: null, status: { not: "ON_LEAVE" } },
      data: {
        siteAssignmentId: site?.id, inDistance: siteCheck?.distance, inAccuracy: body.accuracy,
        appliedGraceMinutes: shift?.graceMinutes ?? settings.lateRules.graceMinutes,
        checkInAt: now, checkInGeoLat: body.lat, checkInGeoLng: body.lng, shiftTypeId: shift?.id,
        source: device ? "FACE_KIOSK" : "PWA",
        status: holiday ? "HOLIDAY" : late.isLate ? "LATE" : "PRESENT",
        lateMinutes: late.lateMinutes, notes,
        presenceMethod: presence.method,
        biometricJson: presence.method === "FACE" && presence.meta ? presence.meta : undefined,
        webauthnJson: presence.method === "PASSKEY" && presence.meta ? presence.meta : undefined,
        punchInSlipId: slip?.id,
      },
    });
    if (claimed.count !== 1) throw new ApiError(409, "Already checked in or approved leave exists for today");
    const record = await tx.attendanceRecord.findUniqueOrThrow({ where: { employeeId_date: { employeeId: targetEmployeeId, date: dateOnly } }, include: { shiftType: true } });
    // Raw punch log, committed with the attendance write (see punch-log.ts).
    await recordAppPunch(tx, {
      companyId: actor.companyId, employeeId: targetEmployeeId, attendanceId: record.id, punchedAt: now,
      direction: "IN", source: device ? "FACE_KIOSK" : "PWA", deviceId: device?.id ?? null,
    });
    await tx.auditLog.create({
      data: {
        companyId: actor.companyId,
        userId: actor.userId,
        action: presence.method ? "ATTENDANCE_CHECK_IN_VERIFIED" : "ATTENDANCE_CHECK_IN",
        entity: "AttendanceRecord",
        entityId: record.id,
        metaJson: {
          accuracy: body.accuracy ?? null,
          date: dateOnly.toISOString().slice(0, 10),
          lateMinutes: late.lateMinutes,
          presence: presence.method,
          device: device?.code ?? null,
          ...(actor.employeeId !== targetEmployeeId ? { verifiedFor: targetEmployeeId } : {}),
        },
      },
    });
    if (late.isEscalation) {
      const users = await tx.user.findMany({ where: { companyId: actor.companyId, isActive: true, role: { in: ["ADMIN", "HR"] } }, select: { id: true } });
      if (users.length) {
        await tx.notification.createMany({
          data: users.map((user) => ({ userId: user.id, title: "Late-arrival escalation", body: `${actor.name} has ${lateCount + 1} late marks this month.`, link: "/reports", type: "ATTENDANCE" })),
        });
      }
    }
    return record;
  });

  return { record, late, presence: { method: presence.method, note: presence.note } };
}

export async function performCheckOut(actor: Actor, targetEmployeeId: string, body: PunchBody) {
  const { presence, device, settings } = await presenceGate({ actor, targetEmployeeId, body });
  const now = new Date();
  const today = dateOnlyInTimeZone(now, settings.timezone);
  const yesterday = addCalendarDays(today, -1);
  const record = await db.attendanceRecord.findFirst({
    where: {
      companyId: actor.companyId,
      employeeId: targetEmployeeId,
      date: { in: [today, yesterday] },
      checkInAt: { not: null },
      checkOutAt: null,
    },
    orderBy: { date: "desc" },
  });
  if (!record?.checkInAt) throw new NoOpenCheckInError();
  if (now.getTime() - record.checkInAt.getTime() > MAX_OPEN_CHECK_IN_MS) {
    throw new ApiError(400, "This check-in is too old to close; submit a regularization request");
  }
  if (await isDateInLockedPayroll(actor.companyId, record.date)) throw new ApiError(409, PAYROLL_LOCKED_MESSAGE);

  const site = await assignedSite(actor.companyId, targetEmployeeId, record.date);
  const siteCheck = site ? checkAssignedSite(site, actor.companyId, body, true) : null;
  const geo = siteCheck ?? (await checkPunchGeoFence(actor.companyId, targetEmployeeId, body.lat, body.lng, settings.enforceGeoFence, body.accuracy));
  if (!geo.allowed) {
    await db.auditLog.create({
      data: {
        companyId: actor.companyId,
        userId: actor.userId,
        action: "GEOFENCE_DENIED",
        entity: "Employee",
        entityId: targetEmployeeId,
        metaJson: { assignmentId: site?.id ?? null, event: "out", reason: geo.error ?? "Outside location", accuracy: body.accuracy ?? null, device: device?.code ?? null },
      },
    });
    throw new ApiError(403, geo.error || "Punch is outside the permitted location");
  }

  const shift = record.shiftTypeId
    ? await db.shiftType.findFirst({ where: { id: record.shiftTypeId, companyId: actor.companyId } })
    : await resolveShift(actor.companyId, targetEmployeeId, record.date);
  const priorLateCount = await db.attendanceRecord.count({
    where: { employeeId: targetEmployeeId, companyId: actor.companyId, status: "LATE", date: { gte: monthStart(record.date.toISOString().slice(0, 7)), lt: record.date } },
  });
  const passes = await db.gatePass.findMany({ where: { employeeId: targetEmployeeId, date: record.date, status: { in: ["PENDING", "APPROVED"] } } });
  if (passes.some((p) => !p.returnAt)) throw new ApiError(409, "Return or cancel the open gate pass before checkout");
  const computed = await computePunchPair({
    unpaidMinutes: passes.reduce((sum, p) => sum + (p.paid ? 0 : p.minutes), 0),
    companyId: actor.companyId, employeeId: targetEmployeeId, date: record.date,
    shift: shift && record.appliedGraceMinutes != null ? { ...shift, graceMinutes: record.appliedGraceMinutes } : shift,
    checkInAt: record.checkInAt, checkOutAt: now, settings,
    existingLateCountThisMonth: priorLateCount,
  });
  const notes = [computed.notes, geo.note, presence.note].filter(Boolean).join("; ") || null;

  const updated = await db.$transaction(async (tx) => {
    const slip = await consumePunchSlip(tx, { companyId: actor.companyId, employeeId: targetEmployeeId, moment: "OUT", token: body.slip });
    const latest = await tx.gatePass.count({ where: { employeeId: targetEmployeeId, date: record.date, status: { in: ["PENDING", "APPROVED"] } } });
    if (latest !== passes.length) throw new ApiError(409, "Gate pass changed. Retry checkout");
    const claim = await tx.attendanceRecord.updateMany({
      where: { id: record.id, checkOutAt: null, checkInAt: record.checkInAt },
      data: { checkOutAt: now },
    });
    if (claim.count !== 1) throw new ApiError(409, "This check-in has already been closed or changed");
    // Overtime requested in advance and approved before the shift carries no
    // worked minutes until now: fill in what was actually worked, never more
    // than was approved, and keep the approval.
    const preApproved = await tx.overtimeLog.findFirst({
      where: { employeeId: targetEmployeeId, date: record.date, status: "APPROVED", plannedMinutes: { not: null } },
    });
    if (preApproved) {
      await tx.overtimeLog.update({
        where: { id: preApproved.id },
        data: {
          actualMinutes: Math.min(computed.otMinutes, preApproved.plannedMinutes ?? 0),
          shiftTypeId: preApproved.shiftTypeId ?? shift?.id, payslipId: null,
          ...(computed.otMinutes > 0 ? { otType: computed.otType ?? preApproved.otType, multiplier: computed.otMultiplier } : {}),
        },
      });
    } else if (computed.otMinutes > 0 && settings.otRules.autoDetectFromAttendance) {
      const approved = !settings.otRules.requirePreApproval;
      await tx.overtimeLog.upsert({
        where: { employeeId_date: { employeeId: targetEmployeeId, date: record.date } },
        create: {
          companyId: actor.companyId, employeeId: targetEmployeeId, date: record.date,
          shiftTypeId: shift?.id, otType: computed.otType ?? "WEEKDAY",
          actualMinutes: computed.otMinutes, multiplier: computed.otMultiplier,
          status: approved ? "APPROVED" : "AUTO_DRAFT", approvedAt: approved ? now : null,
          reason: notes,
        },
        update: {
          actualMinutes: computed.otMinutes, otType: computed.otType ?? "WEEKDAY",
          multiplier: computed.otMultiplier, status: approved ? "APPROVED" : "AUTO_DRAFT",
          approvedAt: approved ? now : null, approvedById: null, payslipId: null, reason: notes,
        },
      });
    } else if (settings.otRules.autoDetectFromAttendance) {
      await tx.overtimeLog.deleteMany({ where: { employeeId: targetEmployeeId, date: record.date, status: { in: ["AUTO_DRAFT", "APPROVED"] } } });
    }
    const updated = await tx.attendanceRecord.update({
      where: { id: record.id },
      data: {
        outDistance: siteCheck?.distance, outAccuracy: body.accuracy, checkOutAt: now, checkOutGeoLat: body.lat, checkOutGeoLng: body.lng,
        status: computed.status, lateMinutes: computed.lateMinutes,
        earlyLeaveMinutes: computed.earlyLeaveMinutes, workedMinutes: computed.workedMinutes,
        otMinutes: computed.otMinutes, notes,
        presenceMethod: presence.method ?? record.presenceMethod,
        biometricJson: presence.method === "FACE" && presence.meta ? presence.meta : (record.biometricJson ?? undefined),
        webauthnJson: presence.method === "PASSKEY" && presence.meta ? presence.meta : (record.webauthnJson ?? undefined),
        punchOutSlipId: slip?.id,
      },
      include: { shiftType: true },
    });
    await recordAppPunch(tx, {
      companyId: actor.companyId, employeeId: targetEmployeeId, attendanceId: record.id, punchedAt: now,
      direction: "OUT", source: device ? "FACE_KIOSK" : "PWA", deviceId: device?.id ?? null,
    });
    await tx.auditLog.create({
      data: {
        companyId: actor.companyId,
        userId: actor.userId,
        action: presence.method ? "ATTENDANCE_CHECK_OUT_VERIFIED" : "ATTENDANCE_CHECK_OUT",
        entity: "AttendanceRecord",
        entityId: record.id,
        metaJson: {
          accuracy: body.accuracy ?? null,
          workedMinutes: computed.workedMinutes,
          otMinutes: computed.otMinutes,
          presence: presence.method,
          device: device?.code ?? null,
          ...(actor.employeeId !== targetEmployeeId ? { verifiedFor: targetEmployeeId } : {}),
        },
      },
    });
    return updated;
  }, { isolationLevel: "Serializable" });

  return { record: updated, computed: { ...computed, notes }, presence: { method: presence.method, note: presence.note } };
}

/**
 * Checkout with nothing to close. Kept at HTTP 400 with the same message for
 * the phone/terminal, but a distinct type so the office kiosk can turn exactly
 * this case (and nothing else) into a "missed check-in" review for HR.
 */
export class NoOpenCheckInError extends ApiError {
  constructor() {
    super(400, "No open check-in for today or the previous night");
  }
}

/** Checkouts older than this are refused by performCheckOut. */
export const MAX_OPEN_CHECK_IN_MS = 36 * 60 * 60 * 1000;
/**
 * How long after a night shift's scheduled end the kiosk still offers
 * "check out" for it. Later than this a forgotten checkout is left for HR
 * (the kiosk offers IN and the server explains the open check-in) instead of
 * closing the night with a whole extra day of hours.
 */
export const NIGHT_CHECKOUT_GRACE_MINUTES = 12 * 60;

export interface KioskRecordState {
  date: Date;
  checkInAt: Date | null;
  checkOutAt: Date | null;
  shift: { startTime: string; endTime: string } | null;
}

/**
 * What the kiosk should offer an employee right now, from their records dated
 * today and yesterday (company timezone). Mirrors the punch pipeline:
 *  - performCheckOut closes an open check-in from today, else from yesterday;
 *  - performCheckIn attributes a punch in the overnight tail of yesterday's
 *    shift to yesterday (inOvernightTail).
 * So a night-shift worker who checked in last night is reported as "in" and
 * is offered OUT, instead of the kiosk sending IN and getting a 409.
 * Returns null when there is nothing to report (no punch yet).
 */
export function kioskPunchState(
  records: { today?: KioskRecordState | null; yesterday?: KioskRecordState | null },
  now: Date,
  minuteOfDay: number,
): { checkedIn: boolean; checkedOut: boolean } | null {
  const { today, yesterday } = records;
  const fresh = (r: KioskRecordState) => !!r.checkInAt && now.getTime() - r.checkInAt.getTime() <= MAX_OPEN_CHECK_IN_MS;
  if (today?.checkInAt && !today.checkOutAt && fresh(today)) return { checkedIn: true, checkedOut: false };
  if (yesterday?.checkInAt && yesterday.shift) {
    const window = shiftWindow(yesterday.shift.startTime, yesterday.shift.endTime);
    const overnight = window.end > 24 * 60;
    const tailEnd = window.end - 24 * 60;
    if (!yesterday.checkOutAt && overnight && fresh(yesterday) && minuteOfDay < Math.min(24 * 60, tailEnd + NIGHT_CHECKOUT_GRACE_MINUTES)) {
      return { checkedIn: true, checkedOut: false };
    }
    // Inside the tail a new IN would be attributed to yesterday's record.
    if (inOvernightTail(yesterday.shift, minuteOfDay)) return { checkedIn: true, checkedOut: !!yesterday.checkOutAt };
  }
  if (today) return { checkedIn: !!today.checkInAt, checkedOut: !!today.checkOutAt };
  return null;
}

/** Active status for a target employee; the kiosk may only punch real employees. */
export async function presenceTarget(companyId: string, employeeId: string) {
  const employee = await db.employee.findFirst({
    where: { id: employeeId, companyId, status: { in: ["ACTIVE", "ON_LEAVE"] } },
    select: { id: true, firstName: true, lastName: true, employeeCode: true, userId: true },
  });
  if (!employee) throw new ApiError(404, "Employee not found or inactive");
  return employee;
}

export type { Prisma };
