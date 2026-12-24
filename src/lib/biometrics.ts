/**
 * Presence verification (face and device-bound passkey/fingerprint).
 *
 * Two independent evidence types are stored on an AttendanceRecord:
 *  - `biometricJson` — the face match computed on an office device (we never
 *    receive the camera image itself) plus template/device metadata.
 *  - `webauthnJson` — a signed assertion from the platform authenticator
 *    (Android/iOS passkey protected by the device fingerprint/face unlock).
 *
 * A server-side policy (company settings) decides which evidence is mandatory
 * and who is allowed to verify a coworker. Everything here fails closed: if a
 * policy is enabled but evidence is missing, the punch is refused.
 */
import { z } from "zod";
import { db } from "./db";
import type { Prisma } from "@prisma/client";
import { ApiError } from "./errors";
import { looksReplayed, matchDescriptor, storedVector } from "./face-match";

export const BIOMETRIC_METHODS = ["FACE", "PASSKEY", "FACE_PASSKEY"] as const;
export type PresenceMethod = (typeof BIOMETRIC_METHODS)[number];

export interface BiometricPolicy {
  /** Require a verified face or passkey before any punch is accepted. */
  faceRequired: boolean;
  /** Minimum face similarity (1 - euclidean distance of 128-d descriptors). */
  matchThreshold: number;
  /** Liveness/quality floor reported by the engine (0..100). */
  minimumQuality: number;
  /** Ask the device authenticator for the fingerprint/passkey. */
  passkeyRequired: boolean;
  /** Allow enrolled employees to verify a coworker on a shared office device. */
  buddyPunch: boolean;
  /** Optional allowlist of User ids allowed as verifier (empty = any HR/Admin). */
  supervisorIds: string[];
}

export const DEFAULT_BIOMETRIC_POLICY: BiometricPolicy = {
  faceRequired: false,
  matchThreshold: 0.55,
  minimumQuality: 55,
  passkeyRequired: false,
  buddyPunch: false,
  supervisorIds: [],
};

export const biometricPolicySchema = z
  .object({
    faceRequired: z.boolean(),
    matchThreshold: z.number().min(0.4).max(0.95),
    minimumQuality: z.number().int().min(30).max(99),
    passkeyRequired: z.boolean(),
    buddyPunch: z.boolean(),
    supervisorIds: z.array(z.string().min(1)).max(50),
  })
  .strict();

export function resolveBiometricPolicy(raw: unknown): BiometricPolicy {
  const parsed = biometricPolicySchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : DEFAULT_BIOMETRIC_POLICY;
}

export const faceEvidence = z.object({
  method: z.literal("FACE"),
  /** 128-dimensional face descriptor produced on the device. */
  descriptor: z.array(z.number().min(-2).max(2)).length(128),
  /**
   * Accepted from older clients and ignored: the server computes the
   * similarity itself and never trusts a client figure.
   */
  similarity: z.number().min(0).max(1).optional(),
  quality: z.number().min(0).max(100),
  /** ISO timestamp from the capturing device; bounded against the server clock. */
  capturedAt: z.string().datetime(),
  /** Template the server matched (kiosk identify); omitted = best of the employee's active templates. */
  templateId: z.string().min(1).optional(),
  /** Shared office station identifier, when the device is a kiosk. */
  stationId: z.string().max(120).optional(),
  /**
   * Set only when a coworker/supervisor runs the scan for someone else. The
   * server verifies the operator's own identity and permission separately.
   */
  operatorDescriptor: z.array(z.number().min(-2).max(2)).length(128).optional(),
});

export const passkeyEvidence = z.object({
  method: z.literal("PASSKEY"),
  credentialId: z.string().min(1),
});

export const presenceEvidenceSchema = z.union([faceEvidence, passkeyEvidence]);
export type PresenceEvidence = z.infer<typeof presenceEvidenceSchema>;

const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** Euclidean distance of two equal-length descriptors. */
export function descriptorDistance(a: readonly number[], b: readonly number[]) {
  if (a.length !== b.length) throw new ApiError(400, "Face descriptors must have the same length");
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

/** Mean of several enrollment captures; keeps noise down and stays deterministic. */
export function averageDescriptor(samples: readonly (readonly number[])[]) {
  if (!samples.length) throw new ApiError(400, "At least one face sample is required");
  const out = new Array(samples[0].length).fill(0);
  for (const sample of samples) {
    if (sample.length !== out.length) throw new ApiError(400, "Face samples must all have the same length");
    for (let i = 0; i < out.length; i++) out[i] += sample[i] / samples.length;
  }
  return out.map(round);
}

export function templateMatches(template: readonly number[], descriptor: readonly number[], threshold: number) {
  const distance = descriptorDistance(template, descriptor);
  return { distance, similarity: Number((1 - distance).toFixed(4)), matched: 1 - distance >= threshold };
}

const clockSkewMs = 3 * 60 * 1000;

/** Scan freshness and quality, the same for the kiosk identify step and a punch. */
export function assertFreshCapture(input: { capturedAt: string; quality: number }, policy: Pick<BiometricPolicy, "minimumQuality">) {
  const captured = new Date(input.capturedAt);
  if (Number.isNaN(captured.getTime()) || Math.abs(Date.now() - captured.getTime()) > clockSkewMs) {
    throw new ApiError(400, "The scan is stale. Look at the camera again.");
  }
  if (input.quality < policy.minimumQuality) {
    throw new ApiError(400, "Camera image is too unclear. Improve the lighting and retry.");
  }
  return captured;
}

const REPLAY_MESSAGE = "This scan is a copy of a stored face, not a live capture. Look at the camera again.";

/**
 * Validate face evidence against the enrolled template stored on the server.
 * Any client similarity is ignored; the match is computed here.
 */
export async function verifyFaceEvidence(input: {
  companyId: string;
  employeeId: string;
  evidence: Extract<PresenceEvidence, { method: "FACE" }>;
  policy: BiometricPolicy;
}) {
  const { companyId, employeeId, evidence, policy } = input;
  const captured = assertFreshCapture(evidence, policy);
  const templates = await db.faceTemplate.findMany({
    where: { companyId, employeeId, status: "ACTIVE", ...(evidence.templateId ? { templateId: evidence.templateId } : {}) },
    orderBy: { enrolledAt: "desc" },
    take: 5,
  });
  const usable = templates.flatMap((t) => {
    const vector = storedVector(t.vector);
    return vector ? [{ ...t, vector }] : [];
  });
  if (!usable.length) {
    throw new ApiError(403, "Face verification is not enrolled for this employee. Ask HR to enroll.");
  }
  // Best of the employee's active templates (normally exactly one).
  const ranked = usable
    .map((t) => ({ template: t, ...templateMatches(t.vector, evidence.descriptor, policy.matchThreshold) }))
    .sort((a, b) => a.distance - b.distance);
  const best = ranked[0];
  if (looksReplayed(best.distance)) {
    await db.faceAttempt.create({
      data: { companyId, employeeId, templateId: best.template.templateId, similarity: best.similarity, distance: best.distance, quality: evidence.quality, outcome: "REPLAY_SUSPECTED", stationId: evidence.stationId ?? null },
    });
    throw new ApiError(403, REPLAY_MESSAGE);
  }
  if (!best.matched) {
    await db.faceAttempt.create({
      data: {
        companyId,
        employeeId,
        templateId: best.template.templateId,
        similarity: best.similarity,
        distance: best.distance,
        quality: evidence.quality,
        outcome: "NO_MATCH",
        stationId: evidence.stationId ?? null,
      },
    });
    throw new ApiError(403, `Face did not match (${(best.similarity * 100).toFixed(1)}%). Retry or ask HR for help.`);
  }
  return { template: best.template, distance: best.distance, similarity: best.similarity, matched: best.matched, capturedAt: captured };
}

/** Templates one identify call ranks at most (bounded read, like the old roster). */
export const IDENTIFY_TEMPLATE_LIMIT = 2000;

/**
 * Server-side 1:N identification for the office kiosk: rank every active
 * template of the company (active employees only) against the captured
 * descriptor. Returns null when nobody reaches the threshold. Throws on a
 * replayed stored vector.
 */
export async function identifyFace(input: {
  companyId: string;
  descriptor: number[];
  quality: number;
  policy: BiometricPolicy;
  stationId?: string | null;
}) {
  const templates = await db.faceTemplate.findMany({
    where: { companyId: input.companyId, status: "ACTIVE", employee: { status: { in: ["ACTIVE", "ON_LEAVE"] } } },
    select: { employeeId: true, templateId: true, vector: true },
    orderBy: [{ employeeId: "asc" }, { templateId: "asc" }],
    take: IDENTIFY_TEMPLATE_LIMIT,
  });
  const usable = templates.flatMap((t) => {
    const vector = storedVector(t.vector);
    return vector ? [{ ...t, vector }] : [];
  });
  const best = matchDescriptor(input.descriptor, usable, input.policy.matchThreshold);
  if (best && looksReplayed(best.distance)) {
    await db.faceAttempt.create({
      data: { companyId: input.companyId, employeeId: best.row.employeeId, templateId: best.row.templateId, similarity: best.similarity, distance: best.distance, quality: input.quality, outcome: "REPLAY_SUSPECTED", stationId: input.stationId ?? null },
    });
    throw new ApiError(403, REPLAY_MESSAGE);
  }
  if (!best) return null;
  return { employeeId: best.row.employeeId, templateId: best.row.templateId, similarity: best.similarity, distance: best.distance };
}

/**
 * A coworker (buddy) punch is only accepted for an authorised operator, and
 * the operator's face must match their own enrolled template in the same scan.
 */
export async function verifyOperator(input: {
  companyId: string;
  operatorEmployeeId?: string | null;
  operatorDescriptor: number[];
  policy: BiometricPolicy;
}) {
  const { companyId, operatorEmployeeId, operatorDescriptor, policy } = input;
  if (!operatorEmployeeId) throw new ApiError(403, "Sign in as an enrolled employee to verify a coworker");
  const template = await db.faceTemplate.findFirst({ where: { companyId, employeeId: operatorEmployeeId, status: "ACTIVE" } });
  const vector = storedVector(template?.vector);
  if (!template || !vector) throw new ApiError(403, "Enroll your own face before verifying coworkers");
  const match = templateMatches(vector, operatorDescriptor, policy.matchThreshold);
  if (looksReplayed(match.distance)) throw new ApiError(403, REPLAY_MESSAGE);
  if (!match.matched) throw new ApiError(403, "The verifying employee's face did not match");
  return { operatorEmployeeId, templateId: template.templateId, similarity: match.similarity };
}

export function presenceMetadata(input: {
  face?: {
    /** The business template id (FaceTemplate.templateId), not the row id. */
    templateId: string;
    similarity: number;
    quality: number;
    stationId?: string;
    operatorEmployeeId?: string;
    operatorSimilarity?: number;
  };
  passkey?: { credentialId: string; verifiedAt: Date; userVerified: boolean };
  method: PresenceMethod;
}) {
  const meta: Record<string, unknown> = { method: input.method, verifiedAt: new Date().toISOString() };
  if (input.face) meta.face = input.face;
  if (input.passkey) {
    meta.passkey = {
      credentialId: input.passkey.credentialId,
      verifiedAt: input.passkey.verifiedAt.toISOString(),
      userVerified: input.passkey.userVerified,
    };
  }
  return meta as Prisma.InputJsonObject;
}

/** Human-readable audit/notes fragment; never includes descriptors. */
export function presenceNote(method: PresenceMethod, similar?: number) {
  if (method === "PASSKEY") return "Verified with device fingerprint/passkey";
  const suffix = similar === undefined ? "" : ` · match ${(similar * 100).toFixed(0)}%`;
  return `Verified with face scan${suffix}`;
}
