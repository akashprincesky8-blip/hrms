/**
 * WebAuthn (passkey) ceremony helpers for device-bound presence verification.
 *
 * The same credential API covers Android/iOS biometrics and Windows Hello; the
 * browser performs the fingerprint/face check with the platform authenticator
 * and we only ever store the public key + credential id. Challenges are
 * single-use, stored in PostgreSQL, bound to the signed-in user and expire.
 */
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { randomBytes } from "node:crypto";
import { db } from "./db";
import { ApiError } from "./errors";
import { writeAudit } from "./audit";

const RP_NAME = "Nypun HRMS";
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

/**
 * rpID must be the registrable domain of the page. WEBAUTHN_RP_ID overrides
 * it for hosted deployments; otherwise the request host is used, which works
 * for office LAN hostnames and localhost without hardcoding a domain.
 *
 * Production fails closed without WEBAUTHN_RP_ID: the Host and
 * X-Forwarded-Host headers are client-controlled there, so they must not
 * pick the domain passkeys are bound to and verified against.
 */
export function relyingParty(request: Request) {
  const configured = process.env.WEBAUTHN_RP_ID?.trim();
  if (!configured && process.env.NODE_ENV === "production") {
    throw new ApiError(503, "Passkeys are not configured on this server. Ask your administrator to set WEBAUTHN_RP_ID.");
  }
  const host = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() || request.headers.get("host") || "localhost";
  const rpID = configured || host.split(":")[0];
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const origin = configured
    ? (process.env.WEBAUTHN_ORIGIN?.trim() || `https://${rpID}`)
    : `${proto || "http"}://${host}`;
  return { rpID, origin, rpName: RP_NAME };
}

/** Purpose strings used for the challenge rows. Adding one never widens an
 *  existing flow: each purpose is consumed by exactly one verification path. */
export const ChallengePurpose = {
  register: "REGISTER",
  authenticate: "AUTHENTICATE",
  /** Operator (HR/ADMIN/MANAGER) unlocking the office kiosk with their own face. */
  kioskOperator: "KIOSK_OPERATOR",
  /** The employee's assertion produced on the kiosk right before a punch. */
  kioskPunch: "KIOSK_PUNCH",
} as const;

export type ChallengePurposeValue = (typeof ChallengePurpose)[keyof typeof ChallengePurpose];

export async function credentialCount(userId: string) {
  return db.webAuthnCredential.count({ where: { userId } });
}

export async function registrationOptions(input: {
  request: Request;
  userId: string;
  userName: string;
  displayName: string;
  companyId: string;
}) {
  const { rpID, rpName } = relyingParty(input.request);
  await db.webAuthnChallenge.deleteMany({ where: { userId: input.userId, purpose: "REGISTER" } });
  const existing = await db.webAuthnCredential.findMany({ where: { userId: input.userId }, select: { credentialId: true } });
  const options = await generateRegistrationOptions({
    rpName,
    rpID,
    userID: new TextEncoder().encode(input.userId),
    userName: input.userName,
    userDisplayName: input.displayName,
    attestationType: "none",
    excludeCredentials: existing.map((c) => ({ id: c.credentialId })),
    authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "required", userVerification: "required" },
  });
  await db.webAuthnChallenge.create({
    data: {
      companyId: input.companyId,
      userId: input.userId,
      challenge: options.challenge,
      purpose: "REGISTER",
      expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
    },
  });
  return options;
}

export async function completeRegistration(input: {
  request: Request;
  userId: string;
  companyId: string;
  response: RegistrationResponseJSON;
  label?: string;
}) {
  const { rpID, origin } = relyingParty(input.request);
  // The challenge value lives inside clientDataJSON; read it on the server
  // rather than trusting a value posted by the browser.
  let clientData: { challenge?: string; origin?: string; type?: string };
  try {
    clientData = JSON.parse(Buffer.from(input.response.response.clientDataJSON, "base64url").toString("utf8"));
  } catch {
    throw new ApiError(400, "Invalid device response");
  }
  if (clientData.type !== "webauthn.create" || clientData.origin !== origin) {
    throw new ApiError(400, "This device cannot be enrolled from this site");
  }
  const stored = await db.webAuthnChallenge.findFirst({
    where: { userId: input.userId, purpose: ChallengePurpose.register, challenge: clientData.challenge ?? "", expiresAt: { gt: new Date() } },
  });
  if (!stored) throw new ApiError(400, "The enrollment request expired. Try again.");
  const verification = await verifyRegistrationResponse({
    response: input.response,
    expectedChallenge: stored.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
  }).catch(() => null);
  if (!verification?.verified || !verification.registrationInfo) {
    await db.webAuthnChallenge.delete({ where: { id: stored.id } });
    throw new ApiError(400, "Device verification failed. Use the device's own fingerprint or face unlock.");
  }
  const { credential } = verification.registrationInfo;
  await db.$transaction([
    db.webAuthnCredential.create({
      data: {
        companyId: input.companyId,
        userId: input.userId,
        credentialId: credential.id,
        publicKey: Buffer.from(credential.publicKey),
        counter: credential.counter,
        transports: credential.transports ?? [],
        deviceType: verification.registrationInfo.credentialDeviceType,
        backedUp: verification.registrationInfo.credentialBackedUp,
        label: input.label?.slice(0, 60) || "Office device",
      },
    }),
    db.webAuthnChallenge.delete({ where: { id: stored.id } }),
  ]);
  await writeAudit({ companyId: input.companyId, userId: input.userId, action: "PASSKEY_ENROLLED", entity: "WebAuthnCredential", entityId: credential.id });
  return { credentialId: credential.id };
}

export async function authenticationOptions(input: { request: Request; userId: string; companyId: string }) {
  const { rpID } = relyingParty(input.request);
  const credentials = await db.webAuthnCredential.findMany({ where: { userId: input.userId } });
  if (!credentials.length) throw new ApiError(400, "No fingerprint/passkey is enrolled on this account yet");
  await db.webAuthnChallenge.deleteMany({ where: { userId: input.userId, purpose: "AUTHENTICATE" } });
  const options = await generateAuthenticationOptions({
    rpID,
    allowCredentials: credentials.map((c) => ({
      id: c.credentialId,
      transports: (c.transports as AuthenticatorTransport[]) ?? undefined,
    })),
    userVerification: "required",
  });
  await db.webAuthnChallenge.create({
    data: {
      companyId: input.companyId,
      userId: input.userId,
      challenge: options.challenge,
      purpose: "AUTHENTICATE",
      expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
    },
  });
  return options;
}

/**
 * Verify an assertion. The challenge row is deleted before the (slow) crypto
 * check is committed so a replayed response can never be verified twice.
 */
export async function completeAuthentication(input: {
  request: Request;
  userId: string;
  companyId: string;
  response: AuthenticationResponseJSON;
  /** Kiosk punches use their own purpose so a punch assertion can never be
   *  replayed as a session unlock (or the reverse). */
  purpose?: ChallengePurposeValue;
}) {
  const { rpID, origin } = relyingParty(input.request);
  let clientData: { challenge?: string; origin?: string; type?: string };
  try {
    clientData = JSON.parse(Buffer.from(input.response.response.clientDataJSON, "base64url").toString("utf8"));
  } catch {
    throw new ApiError(400, "Invalid device response");
  }
  if (clientData.type !== "webauthn.get" || clientData.origin !== origin) {
    throw new ApiError(400, "This device cannot be verified from this site");
  }
  const stored = await db.webAuthnChallenge.findFirst({
    where: { userId: input.userId, purpose: input.purpose ?? ChallengePurpose.authenticate, challenge: clientData.challenge ?? "", expiresAt: { gt: new Date() } },
  });
  if (!stored) throw new ApiError(400, "The fingerprint request expired. Try again.");
  const claimed = await db.webAuthnChallenge.deleteMany({ where: { id: stored.id } });
  if (claimed.count !== 1) throw new ApiError(400, "The fingerprint request was already used. Try again.");

  const credential = await db.webAuthnCredential.findFirst({
    where: { userId: input.userId, companyId: input.companyId, credentialId: input.response.id },
  });
  if (!credential) throw new ApiError(404, "This device is not enrolled for the account");
  const verification = await verifyAuthenticationResponse({
    response: input.response,
    expectedChallenge: stored.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
    credential: {
      id: credential.credentialId,
      publicKey: new Uint8Array(credential.publicKey),
      counter: credential.counter,
      transports: (credential.transports as AuthenticatorTransport[]) ?? undefined,
    },
  }).catch(() => null);
  if (!verification?.verified) throw new ApiError(401, "Fingerprint or device unlock failed");
  await db.webAuthnCredential.update({
    where: { id: credential.id },
    data: { counter: verification.authenticationInfo.newCounter, lastUsedAt: new Date() },
  });
  return {
    credentialId: credential.id,
    verifiedAt: new Date(),
    userVerified: verification.authenticationInfo.userVerified,
  };
}

/**
 * Issue a challenge for a kiosk purpose. Every purpose keeps its own row so a
 * challenge minted for `KIOSK_OPERATOR` can never satisfy a `KIOSK_PUNCH`
 * verification (or the other way round).
 */
export async function issueChallenge(input: {
  companyId: string;
  userId: string;
  purpose: ChallengePurposeValue;
  ttlMs?: number;
}) {
  const challenge = randomBytes(32).toString("base64url");
  await db.webAuthnChallenge.deleteMany({ where: { userId: input.userId, purpose: input.purpose } });
  await db.webAuthnChallenge.create({
    data: {
      companyId: input.companyId,
      userId: input.userId,
      challenge,
      purpose: input.purpose,
      expiresAt: new Date(Date.now() + (input.ttlMs ?? CHALLENGE_TTL_MS)),
    },
  });
  return challenge;
}

/**
 * Single-use consumption: delete-then-return so two concurrent requests can
 * never both get the same challenge.
 */
export async function consumeChallenge(input: {
  userId: string;
  purpose: ChallengePurposeValue;
  challenge: string;
}) {
  if (!input.challenge) throw new ApiError(400, "Verification challenge missing");
  const row = await db.webAuthnChallenge.findFirst({
    where: { userId: input.userId, purpose: input.purpose, challenge: input.challenge, expiresAt: { gt: new Date() } },
  });
  if (!row) throw new ApiError(400, "This verification expired. Scan again.");
  const claimed = await db.webAuthnChallenge.deleteMany({ where: { id: row.id } });
  if (claimed.count !== 1) throw new ApiError(400, "This verification was already used. Scan again.");
  return row;
}

/**
 * Passkey options for an employee punching on the shared office device. The
 * device is already authenticated; the employee's credentials on this phone
 * are asserted with the phone's own fingerprint/face unlock.
 */
export async function kioskAuthenticationOptions(input: { request: Request; userId: string; companyId: string }) {
  const { rpID } = relyingParty(input.request);
  const credentials = await db.webAuthnCredential.findMany({ where: { userId: input.userId } });
  if (!credentials.length) {
    throw new ApiError(400, "No fingerprint or device unlock is enrolled on this phone for this employee");
  }
  const options = await generateAuthenticationOptions({
    rpID,
    allowCredentials: credentials.map((c) => ({
      id: c.credentialId,
      transports: (c.transports as AuthenticatorTransport[]) ?? undefined,
    })),
    userVerification: "required",
  });
  await db.webAuthnChallenge.deleteMany({ where: { userId: input.userId, purpose: ChallengePurpose.kioskPunch } });
  await db.webAuthnChallenge.create({
    data: {
      companyId: input.companyId,
      userId: input.userId,
      challenge: options.challenge,
      purpose: ChallengePurpose.kioskPunch,
      expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
    },
  });
  return options;
}
