import { describe, expect, it, vi } from "vitest";

/**
 * Pure-logic coverage for the face attendance layer.
 *
 * The browser engine, the camera and the network are not involved: these tests
 * pin the maths and the matcher that decide whether a captured descriptor is
 * close enough to an enrolled template, plus the small client-side ranking used
 * by the kiosk before it ever calls the server.
 */

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/ratelimit", () => ({ rateLimit: () => ({ allowed: true }), clientIp: () => "127.0.0.1" }));
vi.mock("@/lib/session-secret", () => ({ sessionSecret: () => "x".repeat(32) }));

import {
  DEFAULT_BIOMETRIC_POLICY,
  averageDescriptor,
  biometricPolicySchema,
  descriptorDistance,
  resolveBiometricPolicy,
  templateMatches,
} from "../src/lib/biometrics";
import { matchDescriptor, type EnrolledFace } from "../src/lib/face-client";

const vec = (seed: number, length = 128) => Array.from({ length }, (_, i) => Math.sin(seed * 7 + i) / 10);
const jitter = (base: number[], amount: number) => base.map((v, i) => v + Math.sin(i * 13 + amount) * amount);

describe("face descriptor maths", () => {
  it("measures euclidean distance and refuses mismatched lengths", () => {
    expect(descriptorDistance([0, 0], [3, 4])).toBe(5);
    expect(descriptorDistance([1, 2, 3], [1, 2, 3])).toBe(0);
    // Mismatched descriptor sizes are a hard error, never a silent match.
    expect(() => descriptorDistance([0, 0], [0, 0, 0])).toThrow();
  });

  it("averages enrolment samples element-wise and rounds to 6 decimals", () => {
    const mean = averageDescriptor([
      [0, 1, 2],
      [2, 3, 4],
      [4, 5, 6],
    ]);
    expect(mean).toEqual([2, 3, 4]);
    const noisy = averageDescriptor([[0.1234567, 0], [0, 0]]);
    expect(noisy[0]).toBe(0.061728);
    expect(() => averageDescriptor([])).toThrow();
  });

  it("only matches inside the configured threshold, and reports similarity", () => {
    const template = vec(1);
    // 128 dimensions: distance ≈ 8 × jitter amplitude, so 0.002 is a close fit.
    const near = jitter(template, 0.002);
    const far = jitter(template, 0.5);
    const nearMatch = templateMatches(template, near, 0.55);
    expect(nearMatch.matched).toBe(true);
    expect(nearMatch.similarity).toBeGreaterThan(0.95);
    expect(templateMatches(template, far, 0.55).matched).toBe(false);
    // Raising the threshold can only make matching stricter.
    expect(templateMatches(template, near, 0.999).matched).toBe(false);
  });

  it("treats a corrupt stored policy as the safe default", () => {
    expect(resolveBiometricPolicy(null)).toEqual(DEFAULT_BIOMETRIC_POLICY);
    expect(resolveBiometricPolicy({ faceRequired: "yes" })).toEqual(DEFAULT_BIOMETRIC_POLICY);
    expect(resolveBiometricPolicy({ ...DEFAULT_BIOMETRIC_POLICY, matchThreshold: 0.2 })).toEqual(DEFAULT_BIOMETRIC_POLICY);
    const ok = resolveBiometricPolicy({ ...DEFAULT_BIOMETRIC_POLICY, matchThreshold: 0.7, buddyPunch: true });
    expect(ok.matchThreshold).toBe(0.7);
    expect(ok.buddyPunch).toBe(true);
    // Unknown keys are rejected rather than silently persisted.
    expect(biometricPolicySchema.safeParse({ ...DEFAULT_BIOMETRIC_POLICY, extra: 1 }).success).toBe(false);
  });
});

describe("kiosk local matcher", () => {
  const enrolled: EnrolledFace[] = [
    { employeeId: "e1", code: "E1", name: "Asha", templateId: "t1", vector: vec(1) },
    { employeeId: "e2", code: "E2", name: "Bilal", templateId: "t2", vector: vec(2) },
    { employeeId: "e3", code: "E3", name: "Chen", templateId: "t3", vector: vec(3) },
  ];

  it("returns the closest enrolled employee above the threshold", () => {
    const match = matchDescriptor(jitter(vec(2), 0.002), enrolled, 0.55);
    expect(match?.row.employeeId).toBe("e2");
    expect(match!.similarity).toBeGreaterThan(0.95);
  });

  it("returns null when nobody is close enough or the roster is empty", () => {
    expect(matchDescriptor(jitter(vec(9), 0.4), enrolled, 0.55)).toBeNull();
    expect(matchDescriptor(vec(1), [], 0.55)).toBeNull();
  });

  it("skips rows with a different descriptor length instead of throwing", () => {
    const broken: EnrolledFace[] = [{ employeeId: "bad", code: "B", name: "Bad", templateId: "tb", vector: [0, 0, 0] }];
    expect(matchDescriptor(vec(1), broken, 0.55)).toBeNull();
  });

  it("picks the best of two equally plausible matches", () => {
    const roster: EnrolledFace[] = [
      { employeeId: "loose", code: "L", name: "Loose", templateId: "tl", vector: jitter(vec(5), 0.01) },
      { employeeId: "tight", code: "T", name: "Tight", templateId: "tt", vector: jitter(vec(5), 0.005) },
    ];
    expect(matchDescriptor(vec(5), roster, 0.55)?.row.employeeId).toBe("tight");
  });
});

describe("kiosk proofs", () => {
  it("signs an identity token for one device and rejects tampering, expiry and reuse elsewhere", async () => {
    const { signIdentity, verifyIdentity, buddySecret, buddySecretValid } = await import("../src/lib/kiosk");
    const token = signIdentity({ deviceId: "d1", companyId: "c", employeeId: "e1", exp: Date.now() + 60_000 });
    expect(verifyIdentity(token, "d1", "c")?.employeeId).toBe("e1");
    // Another device or company cannot reuse it.
    expect(verifyIdentity(token, "d2", "c")).toBeNull();
    expect(verifyIdentity(token, "d1", "other")).toBeNull();
    // A tampered payload fails the MAC check.
    const [body, mac] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ deviceId: "d1", companyId: "c", employeeId: "e2", exp: Date.now() + 60_000 })).toString("base64url");
    expect(verifyIdentity(`${forged}.${mac}`, "d1", "c")).toBeNull();
    expect(verifyIdentity(body, "d1", "c")).toBeNull();
    expect(verifyIdentity("", "d1", "c")).toBeNull();
    expect(verifyIdentity("a.b", "d1", "c")).toBeNull();

    const secret = buddySecret("d1", "op", "e1");
    expect(buddySecretValid({ deviceId: "d1", operatorUserId: "op", targetEmployeeId: "e1", secret })).toBe(true);
    // Bound to the exact operator/employee pair.
    expect(buddySecretValid({ deviceId: "d1", operatorUserId: "op", targetEmployeeId: "e2", secret })).toBe(false);
    expect(buddySecretValid({ deviceId: "d2", operatorUserId: "op", targetEmployeeId: "e1", secret })).toBe(false);
    expect(buddySecretValid({ deviceId: "d1", operatorUserId: "op", targetEmployeeId: "e1", secret: "short" })).toBe(false);
    // Expires after two minutes, and the expiry cannot be edited.
    const old = buddySecret("d1", "op", "e1", Date.now() - 121_000);
    expect(buddySecretValid({ deviceId: "d1", operatorUserId: "op", targetEmployeeId: "e1", secret: old })).toBe(false);
    const [, buddyMacPart] = secret.split(".");
    expect(buddySecretValid({ deviceId: "d1", operatorUserId: "op", targetEmployeeId: "e1", secret: `${Date.now() + 9_999_999}.${buddyMacPart}` })).toBe(false);
  });

  it("rejects an expired identity token", async () => {
    const { signIdentity, verifyIdentity } = await import("../src/lib/kiosk");
    const expired = signIdentity({ deviceId: "d1", companyId: "c", employeeId: "e1", exp: Date.now() - 1 });
    expect(verifyIdentity(expired, "d1", "c")).toBeNull();
  });
});

describe("webauthn relying party and presence fail-closed rules", () => {
  it("derives the relying party from the request or the configured override", async () => {
    const { relyingParty } = await import("../src/lib/webauthn");
    const lan = relyingParty(new Request("http://192.168.1.9:3000/clock", { headers: { host: "192.168.1.9:3000" } }));
    expect(lan.rpID).toBe("192.168.1.9");
    expect(lan.origin).toBe("http://192.168.1.9:3000");

    const proxied = relyingParty(new Request("http://internal/x", { headers: { host: "internal", "x-forwarded-host": "hr.example.com", "x-forwarded-proto": "https" } }));
    expect(proxied.rpID).toBe("hr.example.com");
    expect(proxied.origin).toBe("https://hr.example.com");

    process.env.WEBAUTHN_RP_ID = "hr.example.com";
    try {
      const configured = relyingParty(new Request("http://whatever/x", { headers: { host: "box:3000" } }));
      expect(configured.rpID).toBe("hr.example.com");
      // Without WEBAUTHN_ORIGIN the configured RP implies https.
      expect(configured.origin).toBe("https://hr.example.com");
    } finally {
      delete process.env.WEBAUTHN_RP_ID;
    }
  });

  it("refuses a punch whose required factor is missing", async () => {
    const { verifyPresence } = await import("../src/lib/presence");
    const base = { companyId: "c", employeeId: "e", operatorRole: "EMPLOYEE", policy: { ...DEFAULT_BIOMETRIC_POLICY, faceRequired: true, buddyPunch: true } };
    await expect(verifyPresence({ ...base, evidence: undefined })).rejects.toMatchObject({ status: 400 });

    // Passkey policy: a face alone is not enough when a passkey is demanded.
    await expect(
      verifyPresence({
        ...base,
        policy: { ...DEFAULT_BIOMETRIC_POLICY, passkeyRequired: true },
        evidence: { method: "PASSKEY", credentialId: "x" },
      }),
    ).rejects.toMatchObject({ status: 400 });

    // A coworker cannot be verified when buddy punches are off.
    await expect(
      verifyPresence({ ...base, policy: { ...DEFAULT_BIOMETRIC_POLICY }, operatorEmployeeId: "other", evidence: undefined }),
    ).rejects.toMatchObject({ status: 403 });

    // Someone who is not an approver can never verify a coworker.
    await expect(
      verifyPresence({ ...base, operatorEmployeeId: "other", evidence: undefined }),
    ).rejects.toMatchObject({ status: 403 });

    // No requirement and no evidence is a valid, evidence-free punch.
    await expect(verifyPresence({ ...base, policy: { ...DEFAULT_BIOMETRIC_POLICY }, evidence: undefined })).resolves.toMatchObject({
      method: null,
      source: "PWA",
    });
  });

  it("requires a device face scan when the office device is configured for faces", async () => {
    const { verifyPresence } = await import("../src/lib/presence");
    await expect(
      verifyPresence({ companyId: "c", employeeId: "e", operatorRole: "EMPLOYEE", policy: { ...DEFAULT_BIOMETRIC_POLICY }, evidence: undefined, deviceRequiresFace: true, deviceCode: "GATE1" }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
