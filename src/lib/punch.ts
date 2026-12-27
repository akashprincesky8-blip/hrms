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
import { approvedHalfDayLeave, recordAppPunch, suspensionOn, SUSPENDED_MESSAGE } from "./punch-log";
import { canCloseOpenCheckIn, MAX_OPEN_CHECK_IN_MS } from "./punch-window";
import { withTxRetry } from "./tx-retry";
import type { Prisma, PunchDevice } from "@prisma/client";

export {
  canCloseOpenCheckIn,
  kioskPunchState,
  MAX_OPEN_CHECK_IN_MS,
  NIGHT_CHECKOUT_GRACE_MINUTES,
  type KioskRecordState,
} from "./punch-window";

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
  // A device punch must carry the single-use code the server issued when it
  // identified the face (consumed inside the punch transaction).
  if (device && !body.slip) throw new ApiError(400, "This punch has no punch code from the device. Scan again.");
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
  // A disciplinary suspension bars attendance on its days (payroll pays the
  // subsistence allowance instead). Refused for every punch source.
  const suspended = await suspensionOn(db, actor.companyId, targetEmployeeId, dateOnly);
  if (suspended) {
    await db.auditLog.create({
      data: {
        companyId: actor.companyId, userId: actor.userId === "kiosk" ? null : actor.userId, action: "PUNCH_REFUSED_SUSPENDED",
        entity: "Employee", entityId: targetEmployeeId,
        metaJson: { date: dateOnly.toISOString().slice(0, 10), caseNo: suspended.caseNo, device: device?.code ?? null },
      },
    });
    throw new ApiError(403, SUSPENDED_MESSAGE);
  }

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
  // An approved half-day leave covers half the shift: arriving for the other
  // half is not late, and the day stays HALF_DAY.
  const halfDay = existing?.status === "HALF_DAY" || await approvedHalfDayLeave(db, actor.companyId, targetEmployeeId, dateOnly);
  const lateCount = await db.attendanceRecord.count({
    where: { employeeId: targetEmployeeId, companyId: actor.companyId, status: "LATE", date: { gte: monthStart(dateOnly.toISOString().slice(0, 7)), lt: dateOnly } },
  });
  // Work on a week-off or holiday has no shift start to be late for.
  const weekOff = !holiday && await isWeekOffFor(actor.companyId, targetEmployeeId, dateOnly, settings.weekOffDay, shift);
  let late = { lateMinutes: 0, isLate: false, isEscalation: false, effectiveLateMinutes: 0 };
  if (shift && !holiday && !weekOff && !halfDay) {
    const win = shiftWindow(shift.startTime, shift.endTime, shift.breakMinutes);
    late = computeLateArrival(parseHHMM(shift.startTime), now, {
      ...settings.lateRules,
      graceMinutes: graceMinutesForShift(shift.graceMinutes, settings.lateRules.graceMinutes),
    }, lateCount, settings.timezone, win.end);
  }
  const notes = [geo.note, presence.note, late.isEscalation ? `Late-mark escalation: ${lateCount + 1} this month` : null].filter(Boolean).join("; ") || null;

  const minuteNow = minutesSinceMidnight(now, settings.timezone);
  const record = await withTxRetry(() => db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM Employee WHERE id=${targetEmployeeId} AND companyId=${actor.companyId} FOR UPDATE`;
    const slip = await consumePunchSlip(tx, { companyId: actor.companyId, employeeId: targetEmployeeId, moment: "IN", token: body.slip });
    if (device && slip?.purpose !== "KIOSK") throw new ApiError(400, "This punch code was not issued to an office device. Scan again.");
    const current = await tx.siteAssignment.findUnique({ where: { employeeId_date: { employeeId: targetEmployeeId, date: dateOnly } } });
    if (current?.id !== site?.id) throw new ApiError(409, "Site assignment changed; retry your punch");
    // Only a check-in a checkout can still close blocks a new one. A day
    // shift left open overnight (or anything older) cannot be closed by a
    // punch any more: it waits for HR's regularization, and today's
    // check-in goes ahead.
    const open = await tx.attendanceRecord.findMany({
      where: { companyId: actor.companyId, employeeId: targetEmployeeId, checkInAt: { not: null }, checkOutAt: null, date: { gte: yesterday } },
      select: { date: true, checkInAt: true, checkOutAt: true, shiftType: { select: { startTime: true, endTime: true } } },
    });
    if (open.some((r) => canCloseOpenCheckIn({ ...r, shift: r.shiftType }, today, now, minuteNow))) {
      throw new ApiError(409, "Previous check-in still open. Check out or request a correction first.");
    }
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
        status: holiday ? "HOLIDAY" : halfDay ? "HALF_DAY" : late.isLate ? "LATE" : "PRESENT",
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
  }));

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
  if (record.date.getTime() !== today.getTime()) {
    // Yesterday's check-in closes only for a night shift, until its end +
    // NIGHT_CHECKOUT_GRACE_MINUTES. A forgotten day-shift checkout must not
    // become a 24-hour day with auto-approved overtime.
    const recordShift = record.shiftTypeId
      ? await db.shiftType.findFirst({ where: { id: record.shiftTypeId, companyId: actor.companyId }, select: { startTime: true, endTime: true } })
      : await resolveShift(actor.companyId, targetEmployeeId, record.date);
    if (!canCloseOpenCheckIn({ ...record, shift: recordShift }, today, now, minutesSinceMidnight(now, settings.timezone))) {
      throw new OpenCheckInNeedsRegularizationError(record.date);
    }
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
  // Approved half-day leave: the other half was leave, so neither a late
  // arrival nor an early leave is counted and the day stays HALF_DAY.
  if (record.status === "HALF_DAY" || await approvedHalfDayLeave(db, actor.companyId, targetEmployeeId, record.date)) {
    // The worked half still needs the minimum for a half day; below it the
    // day stays ABSENT (the leave half is paid from the leave itself).
    if (computed.status !== "ABSENT") computed.status = "HALF_DAY";
    computed.lateMinutes = 0;
    computed.earlyLeaveMinutes = 0;
    computed.isEscalation = false;
  }
  const notes = [computed.notes, geo.note, presence.note].filter(Boolean).join("; ") || null;

  const updated = await withTxRetry(() => db.$transaction(async (tx) => {
    const slip = await consumePunchSlip(tx, { companyId: actor.companyId, employeeId: targetEmployeeId, moment: "OUT", token: body.slip });
    if (device && slip?.purpose !== "KIOSK") throw new ApiError(400, "This punch code was not issued to an office device. Scan again.");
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
      // Only auto-detected overtime is cleared: overtime HR entered or
      // approved by hand (a planned request) is never deleted by a checkout.
      await tx.overtimeLog.deleteMany({ where: { employeeId: targetEmployeeId, date: record.date, status: { in: ["AUTO_DRAFT", "APPROVED"] }, plannedMinutes: null, approvedById: null } });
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
  }, { isolationLevel: "Serializable" }));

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

/**
 * Yesterday's check-in is still open but can no longer be closed by a punch
 * (a day shift, or a night shift past its grace). HR regularizes it; today's
 * check-in is allowed.
 */
export class OpenCheckInNeedsRegularizationError extends ApiError {
  constructor(date: Date) {
    super(409, `Your check-in from ${date.toISOString().slice(0, 10)} is still open: submit a regularization`);
  }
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
