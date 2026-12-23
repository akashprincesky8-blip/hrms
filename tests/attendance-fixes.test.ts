import { describe, expect, it, vi } from "vitest";

/**
 * Pure-logic coverage for the attendance audit fixes (kiosk/terminal):
 *  - the kiosk's IN/OUT decision follows the punch pipeline's attribution
 *    rules, so a night-shift worker who checked in last night is offered OUT;
 *  - the buddy-verifier allowlist is compared with User ids (as documented and
 *    as /api/punch/buddy does), and fails closed without one;
 *  - a mobile/session punch is never tagged as a kiosk punch;
 *  - the shared terminal ends its session on a short countdown after a punch.
 * The database-backed paths are in attendance-fixes.integration.test.ts.
 */
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/session-secret", () => ({ sessionSecret: () => "x".repeat(32) }));

import { kioskPunchState, MAX_OPEN_CHECK_IN_MS, NoOpenCheckInError } from "../src/lib/punch";
import { ApiError } from "../src/lib/errors";
import { DEFAULT_BIOMETRIC_POLICY } from "../src/lib/biometrics";
import { verifyPresence } from "../src/lib/presence";
import {
  secondsLeft,
  TERMINAL_AUTO_END_SECONDS,
  TERMINAL_EXTRA_TIME_SECONDS,
  TERMINAL_IDLE_SECONDS,
  terminalAutoEndSeconds,
} from "../src/lib/terminal-session";

const night = { startTime: "22:00", endTime: "06:00" };
const day = { startTime: "09:00", endTime: "18:00" };
const today = new Date("2026-12-23T00:00:00.000Z");
const yesterday = new Date("2026-12-22T00:00:00.000Z");
// The pure helper takes the instant and the company-local minute separately.
const at = (iso: string) => new Date(iso);
const minute = (hh: number, mm = 0) => hh * 60 + mm;

describe("kiosk IN/OUT decision (punch attribution)", () => {
  it("offers OUT for a night shift checked in yesterday, even after the shift's scheduled end", () => {
    const checkInAt = at("2026-12-22T16:30:00.000Z"); // 22:00 IST
    const state = { yesterday: { date: yesterday, checkInAt, checkOutAt: null, shift: night } };
    // 03:00 IST — inside the overnight tail.
    expect(kioskPunchState(state, at("2026-12-22T21:30:00.000Z"), minute(3))).toEqual({ checkedIn: true, checkedOut: false });
    // 07:30 IST — after the 06:00 end, still the same night's checkout.
    expect(kioskPunchState(state, at("2026-12-23T02:00:00.000Z"), minute(7, 30))).toEqual({ checkedIn: true, checkedOut: false });
  });

  it("stops offering last night's checkout once the night is long over", () => {
    const checkInAt = at("2026-12-22T16:30:00.000Z");
    const state = { yesterday: { date: yesterday, checkInAt, checkOutAt: null, shift: night } };
    // 21:00 IST the next evening: the worker is arriving for the next shift.
    expect(kioskPunchState(state, at("2026-12-23T15:30:00.000Z"), minute(21))).toBeNull();
  });

  it("does not turn a day shift left open yesterday into a checkout today", () => {
    const state = { yesterday: { date: yesterday, checkInAt: at("2026-12-22T03:30:00.000Z"), checkOutAt: null, shift: day } };
    expect(kioskPunchState(state, at("2026-12-23T03:30:00.000Z"), minute(9))).toBeNull();
  });

  it("reports a finished night inside the tail as done, so the kiosk does not send a second IN", () => {
    const state = {
      yesterday: { date: yesterday, checkInAt: at("2026-12-22T16:30:00.000Z"), checkOutAt: at("2026-12-22T23:00:00.000Z"), shift: night },
    };
    expect(kioskPunchState(state, at("2026-12-22T23:10:00.000Z"), minute(4, 40))).toEqual({ checkedIn: true, checkedOut: true });
  });

  it("prefers today's open check-in, like performCheckOut", () => {
    const state = {
      today: { date: today, checkInAt: at("2026-12-23T03:30:00.000Z"), checkOutAt: null, shift: day },
      yesterday: { date: yesterday, checkInAt: at("2026-12-22T03:30:00.000Z"), checkOutAt: at("2026-12-22T12:30:00.000Z"), shift: day },
    };
    expect(kioskPunchState(state, at("2026-12-23T08:00:00.000Z"), minute(13, 30))).toEqual({ checkedIn: true, checkedOut: false });
  });

  it("reports today's closed record as done and nothing at all without records", () => {
    const done = { today: { date: today, checkInAt: at("2026-12-23T03:30:00.000Z"), checkOutAt: at("2026-12-23T12:30:00.000Z"), shift: day } };
    expect(kioskPunchState(done, at("2026-12-23T13:00:00.000Z"), minute(18, 30))).toEqual({ checkedIn: true, checkedOut: true });
    expect(kioskPunchState({}, at("2026-12-23T13:00:00.000Z"), minute(18, 30))).toBeNull();
  });

  it("ignores an open check-in older than performCheckOut will close", () => {
    const now = at("2026-12-23T05:00:00.000Z");
    const old = new Date(now.getTime() - MAX_OPEN_CHECK_IN_MS - 60_000);
    const state = { yesterday: { date: yesterday, checkInAt: old, checkOutAt: null, shift: night } };
    expect(kioskPunchState(state, now, minute(10, 30))).toBeNull();
  });

  it("keeps the no-open-check-in error a plain 400 for phones, but distinguishable for the kiosk", () => {
    const error = new NoOpenCheckInError();
    expect(error).toBeInstanceOf(ApiError);
    expect(error.status).toBe(400);
    expect(new ApiError(400, "This check-in is too old to close; submit a regularization request")).not.toBeInstanceOf(NoOpenCheckInError);
  });
});

describe("buddy-verifier allowlist uses User ids", () => {
  const base = {
    companyId: "c",
    employeeId: "worker",
    operatorEmployeeId: "boss-employee",
    operatorRole: "HR",
    evidence: undefined,
  };
  const policy = { ...DEFAULT_BIOMETRIC_POLICY, buddyPunch: true, supervisorIds: ["boss-user"] };

  it("lets a listed User id through to the face check", async () => {
    // Past the allowlist, a buddy punch still needs the face scan (400).
    await expect(verifyPresence({ ...base, policy, operatorUserId: "boss-user" })).rejects.toMatchObject({ status: 400 });
  });

  it("refuses an unlisted user, and an operator employee id that merely equals a listed id", async () => {
    await expect(verifyPresence({ ...base, policy, operatorUserId: "other-user" })).rejects.toMatchObject({ status: 403 });
    await expect(
      verifyPresence({ ...base, operatorEmployeeId: "boss-user", policy, operatorUserId: "other-user" }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("fails closed when the operator's user is unknown", async () => {
    await expect(verifyPresence({ ...base, policy, operatorUserId: null })).rejects.toMatchObject({ status: 403 });
    await expect(verifyPresence({ ...base, policy })).rejects.toMatchObject({ status: 403 });
  });

  it("keeps an empty allowlist meaning any HR/Admin/Manager", async () => {
    await expect(verifyPresence({ ...base, policy: { ...policy, supervisorIds: [] }, operatorUserId: "anyone" })).rejects.toMatchObject({ status: 400 });
  });
});

describe("kiosk source tagging", () => {
  it("never tags a punch as kiosk from a client-reported station id alone", async () => {
    const result = await verifyPresence({ companyId: "c", employeeId: "e", operatorRole: "EMPLOYEE", policy: { ...DEFAULT_BIOMETRIC_POLICY }, evidence: undefined });
    expect(result.source).toBe("PWA");
  });
});

describe("shared terminal auto sign-out", () => {
  it("counts down briefly after a punch and longer while the extra-time form is open", () => {
    expect(terminalAutoEndSeconds({ punched: true, extraTimeOpen: false })).toBe(TERMINAL_AUTO_END_SECONDS);
    expect(TERMINAL_AUTO_END_SECONDS).toBeGreaterThanOrEqual(8);
    expect(TERMINAL_AUTO_END_SECONDS).toBeLessThanOrEqual(15);
    expect(terminalAutoEndSeconds({ punched: true, extraTimeOpen: true })).toBe(TERMINAL_EXTRA_TIME_SECONDS);
    expect(terminalAutoEndSeconds({ punched: false, extraTimeOpen: false })).toBe(TERMINAL_IDLE_SECONDS);
  });

  it("reports whole seconds left and never goes negative", () => {
    expect(secondsLeft(null, 0)).toBeNull();
    expect(secondsLeft(10_000, null)).toBeNull();
    expect(secondsLeft(10_000, 0)).toBe(10);
    expect(secondsLeft(10_000, 9_001)).toBe(1);
    expect(secondsLeft(10_000, 10_000)).toBe(0);
    expect(secondsLeft(10_000, 20_000)).toBe(0);
  });
});
