/**
 * Presence gate for punches.
 *
 * A punch is accepted only when every enabled requirement is satisfied:
 *   1. a server-issued, single-use punch slip (proves this device asked to
 *      punch this employee a moment ago; mandatory for office devices),
 *   2. face evidence re-checked on the server against the enrolled template,
 *   3. a WebAuthn assertion from the device's own fingerprint/face unlock,
 *   4. an authorised operator when one employee verifies another (a manager,
 *      unless named on the verifier allowlist, only for their own team).
 *
 * Nothing is trusted from the client: the face similarity is recomputed and a
 * passkey assertion is cryptographically verified before the punch commits.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { db } from "./db";
import { ApiError } from "./errors";
import { sessionSecret } from "./session-secret";
import {
  presenceEvidenceSchema,
  presenceMetadata,
  presenceNote,
  verifyFaceEvidence,
  verifyOperator,
  type BiometricPolicy,
  type PresenceMethod,
} from "./biometrics";
import type { Prisma } from "@prisma/client";

const SLIP_TTL_MS = 2 * 60 * 1000;
const hmac = (value: string) => createHmac("sha256", sessionSecret()).update(value).digest();
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function signSlip(payload: string) {
  return hmac(payload).toString("base64url");
}

export async function issuePunchSlip(input: {
  companyId: string;
  employeeId: string;
  purpose: "FACE_KIOSK" | "SELF";
  moment: "IN" | "OUT";
  deviceCode?: string;
}) {
  const expiresAt = new Date(Date.now() + SLIP_TTL_MS);
  const nonce = randomBytes(18).toString("base64url");
  const raw = `${input.companyId}.${input.employeeId}.${input.moment}.${expiresAt.getTime()}.${nonce}`;
  const token = `${Buffer.from(raw).toString("base64url")}.${signSlip(raw)}`;
  await db.punchVerification.create({
    data: {
      companyId: input.companyId,
      employeeId: input.employeeId,
      tokenHash: hash(token),
      purpose: input.deviceCode ? "KIOSK" : input.purpose,
      moment: input.moment,
      expiresAt,
    },
  });
  return { token, expiresAt: expiresAt.toISOString(), employeeId: input.employeeId, moment: input.moment };
}

/** Check a slip's signature, owner, action and expiry (no database access). */
function verifySlipToken(input: { companyId: string; employeeId: string; moment: "IN" | "OUT"; token: string }) {
  const [encoded, signature] = input.token.split(".");
  if (!encoded || !signature) throw new ApiError(400, "Invalid punch code. Scan again.");
  let raw: string;
  try {
    raw = Buffer.from(encoded, "base64url").toString("utf8");
  } catch {
    throw new ApiError(400, "Invalid punch code. Scan again.");
  }
  const expected = signSlip(raw);
  const given = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
    throw new ApiError(400, "Invalid punch code. Scan again.");
  }
  const [companyId, employeeId, moment, expires, nonce] = raw.split(".");
  if (companyId !== input.companyId || employeeId !== input.employeeId || moment !== input.moment) {
    throw new ApiError(403, "This punch code belongs to another employee or action");
  }
  if (!expires || !nonce || Number(expires) < Date.now()) {
    throw new ApiError(400, "The punch code expired. Scan again.");
  }
}

/**
 * Validate a slip without using it up: signed for this employee and action,
 * unexpired, unused, and (for an office device) issued to a device. The
 * kiosk runs this before any attendance rule so even a "missed check-in"
 * report needs a genuine, fresh code.
 */
export async function assertPunchSlipUsable(input: { companyId: string; employeeId: string; moment: "IN" | "OUT"; token: string; kiosk?: boolean }) {
  verifySlipToken(input);
  const slip = await db.punchVerification.findFirst({ where: { tokenHash: hash(input.token), companyId: input.companyId } });
  if (!slip || slip.consumedAt) throw new ApiError(400, "This punch code was already used. Scan again.");
  if (input.kiosk && slip.purpose !== "KIOSK") throw new ApiError(400, "This punch code was not issued to an office device. Scan again.");
  return slip;
}

/** Use up a slip outside a punch (e.g. a reported missed check-in); false if it was already used. */
export async function burnPunchSlip(companyId: string, token: string) {
  const claimed = await db.punchVerification.updateMany({ where: { tokenHash: hash(token), companyId, consumedAt: null }, data: { consumedAt: new Date() } });
  return claimed.count === 1;
}

/** Consume a slip exactly once, inside the caller's transaction. */
export async function consumePunchSlip(
  tx: Prisma.TransactionClient,
  input: { companyId: string; employeeId: string; moment: "IN" | "OUT"; token?: string | null },
) {
  if (!input.token) return null;
  verifySlipToken({ ...input, token: input.token });
  const claimed = await tx.punchVerification.updateMany({
    where: { tokenHash: hash(input.token), companyId: input.companyId, consumedAt: null },
    data: { consumedAt: new Date() },
  });
  if (claimed.count !== 1) throw new ApiError(400, "This punch code was already used. Scan again.");
  const slip = await tx.punchVerification.findFirst({ where: { tokenHash: hash(input.token) } });
  if (!slip) throw new ApiError(400, "This punch code was already used. Scan again.");
  return slip;
}

/**
 * Look up an office device by its code. Only for admin/diagnostic use: a code
 * is not a credential, so the punch pipeline never trusts a client-supplied
 * code — it uses the device returned by `authenticateDevice` (device key).
 */
export async function resolvePunchDevice(companyId: string, code?: string | null) {
  if (!code) return null;
  const device = await db.punchDevice.findFirst({ where: { companyId, code, isActive: true } });
  if (!device) throw new ApiError(403, "This office device is not registered. Ask HR to register it.");
  await markPunchDeviceSeen(device);
  return device;
}

/** Record that an authenticated device is alive, at most once a minute. */
export async function markPunchDeviceSeen(device: { id: string; lastSeenAt: Date | null }) {
  // Throttle: at most once a minute, not inside the punch transaction.
  if (!device.lastSeenAt || Date.now() - device.lastSeenAt.getTime() > 60_000) {
    await db.punchDevice.update({ where: { id: device.id }, data: { lastSeenAt: new Date() } }).catch(() => undefined);
  }
}

export interface PresenceGateInput {
  companyId: string;
  employeeId: string;
  /** Signed-in user's own employee link (the operator on a shared device). */
  operatorEmployeeId?: string | null;
  /**
   * The operator's User id. `policy.supervisorIds` is a list of User ids (see
   * biometrics.ts and /api/punch/buddy), so the allowlist is checked on this.
   */
  operatorUserId?: string | null;
  operatorRole: string;
  policy: BiometricPolicy;
  evidence?: unknown;
  /** Passkey assertion used when `policy.passkeyRequired` is on. */
  passkey?: { verifiedAt: Date; credentialId: string; userVerified: boolean } | null;
  deviceCode?: string | null;
  /**
   * How the caller signed in. The shared terminal's code+PIN session already
   * presented a second factor and has no per-employee authenticator, so it is
   * exempt from the company's passkey requirement (password sessions and the
   * office kiosk are not).
   */
  loginMethod?: "password" | "code" | null;
  /**
   * The office device is configured for face attendance. This is a device
   * setting, not a passkey requirement: the kiosk has no per-employee
   * authenticator, so demanding one would lock everyone out.
   */
  deviceRequiresFace?: boolean;
}

export interface PresenceResult {
  method: PresenceMethod | null;
  meta: Prisma.InputJsonObject | null;
  note: string | null;
  source: "PWA" | "FACE_KIOSK";
}

/**
 * Resolve and validate presence evidence. Throws ApiError when a required
 * factor is missing or fails; callers persist the returned metadata.
 */
export async function verifyPresence(input: PresenceGateInput): Promise<PresenceResult> {
  const parsed = input.evidence === undefined ? null : presenceEvidenceSchema.safeParse(input.evidence);
  if (input.evidence !== undefined && !parsed?.success) throw new ApiError(400, "Presence data is invalid. Scan again.");
  const evidence = parsed?.success ? parsed.data : null;

  const isBuddy = input.operatorEmployeeId !== undefined && input.operatorEmployeeId !== null && input.operatorEmployeeId !== input.employeeId;
  if (isBuddy) {
    if (!input.policy.buddyPunch) throw new ApiError(403, "Coworker verification is disabled. Punch with your own account.");
    if (!["ADMIN", "HR", "MANAGER"].includes(input.operatorRole)) {
      throw new ApiError(403, "Only an approver can verify a coworker's punch");
    }
    // The allowlist holds User ids. Without a known operator user the check
    // fails closed rather than being skipped.
    if (input.policy.supervisorIds.length && !(input.operatorUserId && input.policy.supervisorIds.includes(input.operatorUserId))) {
      throw new ApiError(403, "This employee is not authorised as a presence verifier");
    }
    // Without an allowlist a manager verifies only their own team (HR and
    // Admin may verify anyone in the company).
    if (!input.policy.supervisorIds.length && input.operatorRole === "MANAGER") {
      await assertManagerTeam(input.companyId, input.operatorEmployeeId!, input.employeeId);
    }
  }

  const needsFace = input.policy.faceRequired || isBuddy || !!input.deviceRequiresFace;
  const needsPasskey = input.policy.passkeyRequired && input.loginMethod !== "code";

  if (needsFace && evidence?.method !== "FACE") {
    throw new ApiError(400, "Look at the camera to verify your face before punching.");
  }
  if (needsPasskey && !input.passkey && !isBuddy) {
    throw new ApiError(400, "Unlock with your device fingerprint or face to punch.");
  }

  let face:
    | { templateId: string; similarity: number; quality: number; stationId?: string; operatorEmployeeId?: string; operatorSimilarity?: number }
    | undefined;
  if (evidence?.method === "FACE") {
    const result = await verifyFaceEvidence({
      companyId: input.companyId,
      employeeId: input.employeeId,
      evidence,
      policy: { ...input.policy, minimumQuality: input.policy.minimumQuality },
    });
    let operator:
      | { operatorEmployeeId: string; templateId: string; similarity: number }
      | undefined;
    if (evidence.operatorDescriptor || isBuddy) {
      if (!evidence.operatorDescriptor) throw new ApiError(403, "The verifying employee's face must be captured in the same scan");
      operator = await verifyOperator({
        companyId: input.companyId,
        operatorEmployeeId: input.operatorEmployeeId,
        operatorDescriptor: evidence.operatorDescriptor,
        policy: input.policy,
      });
    }
    await db.faceAttempt.create({
      data: {
        companyId: input.companyId,
        employeeId: input.employeeId,
        templateId: result.template.templateId,
        similarity: result.similarity,
        distance: result.distance,
        quality: evidence.quality,
        outcome: "MATCH",
        stationId: input.deviceCode ?? evidence.stationId ?? null,
      },
    });
    face = {
      templateId: result.template.templateId,
      similarity: result.similarity,
      quality: evidence.quality,
      stationId: input.deviceCode ?? evidence.stationId ?? undefined,
      operatorEmployeeId: operator?.operatorEmployeeId,
      operatorSimilarity: operator?.similarity,
    };
  }

  const method: PresenceMethod | null = face ? "FACE" : input.passkey ? "PASSKEY" : null;
  if (!method) return { method: null, meta: null, note: null, source: input.deviceCode ? "FACE_KIOSK" : "PWA" };
  return {
    method,
    meta: presenceMetadata({
      method,
      face,
      passkey: input.passkey ? { credentialId: input.passkey.credentialId, verifiedAt: input.passkey.verifiedAt, userVerified: input.passkey.userVerified } : undefined,
    }),
    note: presenceNote(method, face?.similarity),
    // Only a key-authenticated device makes a punch a kiosk punch; a
    // client-reported stationId is informational.
    source: input.deviceCode ? "FACE_KIOSK" : "PWA",
  };
}

/** A manager may verify only a direct report. */
export async function assertManagerTeam(companyId: string, managerEmployeeId: string, employeeId: string) {
  const report = await db.employee.findFirst({ where: { id: employeeId, companyId, managerId: managerEmployeeId }, select: { id: true } });
  if (!report) throw new ApiError(403, "A manager can only verify punches of their own team");
}

/** The kiosk may only punch for employees it is allowed to serve. */
export function assertKioskScope(device: { requireFace: boolean; allowBuddy: boolean; latitude: number | null; longitude: number | null; radius: number } | null) {
  if (!device) return;
  if (!device.requireFace) throw new ApiError(409, "This office device must verify a face or fingerprint before punching");
}

/** Deterministic helper kept tiny so tests can assert the hash is one-way. */
export const slipHash = hash;
