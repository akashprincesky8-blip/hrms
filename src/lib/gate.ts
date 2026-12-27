import { z } from "zod";
import type { ApprovalRequest, GatePassStatus, Prisma, Role, VehiclePass, Visitor, VisitorPass } from "@prisma/client";
import { db } from "./db";
import { ApiError } from "./errors";
import { cancelApproval, startApproval } from "./approvals";
import { writeAudit } from "./audit";
import { notifyEmployee, notifyUsers, personName } from "./notify";
import { permissionScope } from "./permissions";
import { plantIdsFor } from "./plant-scope";
import { isValidTimeZone, todayISO, zonedDateTimeToUtc } from "./utils";
import { lockKey } from "./db-lock";

/**
 * Gate: visitor passes and vehicle passes of a plant.
 *
 *   visitor invite (gate.visitors.invite) -> PENDING + VISITOR_PASS approval
 *     approved -> APPROVED (host told); rejected -> REJECTED; withdrawn -> CANCELLED
 *   walk-in at the desk (gate.security) -> through approval like an invite, or
 *     APPROVED on the spot when the desk chooses so for that request (audited)
 *   APPROVED + within [expectedAt - 60 min, validTo] + safety briefing -> CHECKED_IN
 *   CHECKED_IN -> CHECKED_OUT (an overstay past validTo may still leave)
 *   PENDING / APPROVED with validTo passed and no check-in -> EXPIRED (on read)
 *
 *   vehicle request -> PENDING + VEHICLE_PASS approval -> APPROVED
 *   APPROVED + within [expectedAt - 6 h, expectedAt + 24 h] -> gate in (CHECKED_IN)
 *   -> gate out (CHECKED_OUT); weights optional, net = |in - out|
 *   PENDING / APPROVED not in by expectedAt + 24 h -> EXPIRED (on read)
 *
 * Privacy: only the last 4 characters of a visitor's ID document are ever
 * stored (the full number is dropped before any write, audit included).
 * Visitor and driver phone numbers go only to the security desk of the plant,
 * the host / requester and ADMIN/HR (see `seesContact`). Approval titles carry
 * no phone or ID data: approvers include managers.
 *
 * Pass numbers are sequential per company and year (VIS/2026/000001,
 * VEH/2026/000001), serialised with an advisory lock like letter references.
 */

type Tx = Prisma.TransactionClient;
type Client = Tx | typeof db;

export type GateActor = { sub: string; companyId: string; role: Role | string; employeeId?: string | null };
/** null: no desk permission. plants null: every plant of the company. */
export type DeskAccess = { plants: string[] | null } | null;

export const VISITOR_PASS_ENTITY = "VisitorPass";
export const VEHICLE_PASS_ENTITY = "VehiclePass";
export const GATE_LINK = "/gate";

/** A visitor may be checked in this long before the expected time. */
export const VISITOR_EARLY_MINUTES = 60;
/** Default pass length when no end time is given. */
export const VISITOR_DEFAULT_HOURS = 8;
/** Longest visitor pass (an auditor on site for a month). */
export const VISITOR_MAX_DAYS = 31;
/** A vehicle may come in this early... */
export const VEHICLE_EARLY_HOURS = 6;
/** ...and this late after its expected time; afterwards the pass expires. */
export const VEHICLE_VALID_HOURS = 24;

export const VEHICLE_TYPES = ["TRUCK", "TEMPO", "TANKER", "CONTAINER", "TRACTOR", "CAR", "BIKE", "OTHER"] as const;
export const VEHICLE_PURPOSES = ["DELIVERY", "DISPATCH", "VISIT", "OTHER"] as const;
export const ID_TYPES = ["AADHAAR", "PAN", "DRIVING_LICENCE", "VOTER_ID", "PASSPORT", "COMPANY_ID", "OTHER"] as const;

export const GATE_STATUS_LABELS: Record<GatePassStatus, string> = {
  PENDING: "Awaiting approval", APPROVED: "Approved", REJECTED: "Rejected", CHECKED_IN: "Inside",
  CHECKED_OUT: "Left", CANCELLED: "Cancelled", EXPIRED: "Expired",
};
const OPEN_STATUSES: GatePassStatus[] = ["PENDING", "APPROVED"];

/** Why a pass that is not APPROVED cannot be checked in / gated in. */
export function passNotOpenMessage(status: GatePassStatus, who: "visitor" | "vehicle"): string {
  if (status === "PENDING") return "This pass is still waiting for approval";
  if (status === "CHECKED_IN") return who === "visitor" ? "The visitor is already checked in on this pass" : "The vehicle is already inside on this pass";
  if (status === "CHECKED_OUT") return `This pass is closed: the ${who} has left`;
  return `This pass is ${GATE_STATUS_LABELS[status].toLowerCase()}`;
}

// ---------- Input shapes (shared by the routes and the pages) ----------

const text = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) => z.string().trim().max(max).optional().transform((v) => (v ? v : undefined));

export const itemsSchema = z.array(z.object({
  name: text(120),
  qty: z.number().int().min(1).max(10000).default(1),
  serialNo: optionalText(60),
  returnable: z.boolean().default(true),
})).max(30).default([]);

export const materialSchema = z.array(z.object({
  description: text(160),
  qty: z.number().positive().max(1_000_000),
  unit: z.string().trim().min(1).max(12).default("NOS"),
})).max(50).default([]);

export const visitorSchema = z.object({
  name: z.string().trim().min(2).max(120),
  phone: z.string().trim().min(7).max(20),
  organisation: optionalText(150),
  idType: z.enum(ID_TYPES).optional(),
  /** Read once to keep the last 4 characters; never stored or logged. */
  idNumber: z.string().trim().max(40).optional(),
});

export type VisitorItem = z.infer<typeof itemsSchema>[number];
export type MaterialLine = z.infer<typeof materialSchema>[number];

// ---------- Pure helpers ----------

/**
 * Digits with an optional leading +, 7 to 15 digits; null when not a phone
 * number. Indian mobiles are kept as their 10 digits (+91 / 0 dropped) so one
 * visitor is found whichever way the number was typed. Only digits, spaces
 * and + - ( ) . are accepted: letters are a typo, never silently dropped.
 */
export function normalisePhone(value: string): string | null {
  const trimmed = value.trim();
  if (!/^\+?[\d\s().-]*$/.test(trimmed)) return null;
  const plus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return null;
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
  return plus ? `+${digits}` : digits;
}

/** Last 4 letters/digits of an ID number, upper-case; null when there are fewer than 4. */
export function idLast4(value: string | null | undefined): string | null {
  const clean = (value ?? "").replace(/[^0-9A-Za-z]/g, "").toUpperCase();
  return clean.length >= 4 ? clean.slice(-4) : null;
}

/** "mh 12-ab 1234" -> "MH12AB1234". Null when nothing usable is left. */
export function normaliseVehicleNo(value: string): string | null {
  const clean = value.toUpperCase().replace(/[^0-9A-Z]/g, "");
  return clean.length >= 4 && clean.length <= 15 ? clean : null;
}

/** |in - out| in kg (2 decimals), or null unless both weights were taken. */
export function netWeight(inKg: number | string | Prisma.Decimal | null | undefined, outKg: number | string | Prisma.Decimal | null | undefined): number | null {
  if (inKg == null || outKg == null) return null;
  return Math.round(Math.abs(Number(inKg.toString()) - Number(outKg.toString())) * 100) / 100;
}

/** Whether a visitor pass may be checked in at `now` (status and window only). */
export function visitorWindowOpen(pass: Pick<VisitorPass, "expectedAt" | "validTo">, now = new Date()): boolean {
  return now.getTime() >= pass.expectedAt.getTime() - VISITOR_EARLY_MINUTES * 60_000 && now.getTime() <= pass.validTo.getTime();
}

export function vehicleValidTo(expectedAt: Date): Date {
  return new Date(expectedAt.getTime() + VEHICLE_VALID_HOURS * 3600_000);
}

export function vehicleWindowOpen(pass: Pick<VehiclePass, "expectedAt">, now = new Date()): boolean {
  return now.getTime() >= pass.expectedAt.getTime() - VEHICLE_EARLY_HOURS * 3600_000 && now.getTime() <= vehicleValidTo(pass.expectedAt).getTime();
}

export function deskCovers(desk: DeskAccess, locationId: string): boolean {
  return !!desk && (desk.plants === null || desk.plants.includes(locationId));
}

/**
 * Contact numbers go to the plant's desk, the host or requester, and ADMIN/HR
 * of that plant only. `plants` is the actor's plant access (`plantIdsFor`):
 * null = every plant; HR limited to some plants sees contacts there only.
 */
export function seesContact(actor: GateActor, desk: DeskAccess, pass: { locationId: string; createdById: string; hostEmployeeId?: string | null }, plants: string[] | null = null): boolean {
  if ((actor.role === "ADMIN" || actor.role === "HR") && (plants === null || plants.includes(pass.locationId))) return true;
  if (deskCovers(desk, pass.locationId)) return true;
  if (pass.createdById === actor.sub) return true;
  return !!actor.employeeId && !!pass.hostEmployeeId && pass.hostEmployeeId === actor.employeeId;
}

// ---------- Access ----------

/**
 * The plants the session may run the security desk for (gate.security):
 * COMPANY = the plants the user may access (all when unrestricted); PLANT = the
 * user's plants, else the plant of their own employee record, else none.
 */
export async function deskAccess(session: GateActor & { role: Role }): Promise<DeskAccess> {
  if (session.role === "CONTRACTOR") return null;
  const scope = await permissionScope(session, "gate.security");
  if (scope === "NONE") return null;
  const ids = await plantIdsFor(session);
  if (scope === "COMPANY" || ids) return { plants: ids };
  if (!session.employeeId) return { plants: [] };
  const own = await db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { locationId: true } });
  return { plants: own?.locationId ? [own.locationId] : [] };
}

/** An active plant of the company, else 404. */
export async function activePlant(client: Pick<Tx, "location">, companyId: string, locationId: string) {
  const plant = await client.location.findFirst({ where: { id: locationId, companyId, isActive: true }, select: { id: true, name: true } });
  if (!plant) throw new ApiError(404, "Plant not found");
  return plant;
}

// ---------- Clock ----------

export async function companyClock(companyId: string, client: Pick<Tx, "company"> = db, now = new Date(), date?: string) {
  const company = await client.company.findUnique({ where: { id: companyId }, select: { timezone: true } });
  const timeZone = company?.timezone && isValidTimeZone(company.timezone) ? company.timezone : "Asia/Kolkata";
  const day = date ?? todayISO(now, timeZone);
  const dayStart = zonedDateTimeToUtc(day, "00:00", timeZone);
  if (!dayStart) throw new ApiError(400, "Date must be in YYYY-MM-DD format");
  return { timeZone, day, dayStart, dayEnd: new Date(dayStart.getTime() + 24 * 3600_000), year: Number(todayISO(now, timeZone).slice(0, 4)) };
}

// ---------- Numbering and expiry ----------

/** Next pass number like "VIS/2026/000007", unique per company. */
export async function nextPassNo(tx: Tx, companyId: string, kind: "VIS" | "VEH", year: number): Promise<string> {
  const prefix = `${kind}/${year}/`;
  await lockKey(tx, `gate-pass:${companyId}:${prefix}`);
  const where = { companyId, passNo: { startsWith: prefix } };
  const last = kind === "VIS"
    ? await tx.visitorPass.findFirst({ where, orderBy: { passNo: "desc" }, select: { passNo: true } })
    : await tx.vehiclePass.findFirst({ where, orderBy: { passNo: "desc" }, select: { passNo: true } });
  const n = last ? Number(last.passNo.slice(prefix.length)) + 1 : 1;
  if (!Number.isSafeInteger(n) || n > 999_999) throw new ApiError(409, "Pass numbers for this year are exhausted");
  return `${prefix}${String(n).padStart(6, "0")}`;
}

/** Visitor passes whose window ended without a check-in become EXPIRED. */
export function expireVisitorPasses(client: Client, companyId: string, now = new Date()) {
  return client.visitorPass.updateMany({ where: { companyId, status: { in: OPEN_STATUSES }, checkInAt: null, validTo: { lt: now } }, data: { status: "EXPIRED" } });
}

/** Vehicle passes not in by expectedAt + 24 h become EXPIRED. */
export function expireVehiclePasses(client: Client, companyId: string, now = new Date()) {
  return client.vehiclePass.updateMany({
    where: { companyId, status: { in: OPEN_STATUSES }, inAt: null, expectedAt: { lt: new Date(now.getTime() - VEHICLE_VALID_HOURS * 3600_000) } },
    data: { status: "EXPIRED" },
  });
}

// ---------- Visitor passes ----------

export interface VisitorPassInput {
  visitor: z.infer<typeof visitorSchema>;
  locationId: string;
  hostEmployeeId: string;
  purpose: string;
  expectedAt: Date;
  validTo: Date;
  items: VisitorItem[];
  /** Created at the gate by the security desk. */
  walkIn: boolean;
  /** Desk only: approve now instead of sending the pass for approval. */
  approveNow: boolean;
}

async function lockVisitorPass(tx: Tx, companyId: string, passId: string): Promise<VisitorPass> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM VisitorPass WHERE id = ${passId} AND companyId = ${companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Visitor pass not found");
  return tx.visitorPass.findUniqueOrThrow({ where: { id: passId } });
}

const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/**
 * Create a visitor pass. The caller has checked the host is within the
 * actor's invite scope and, for a walk-in, that the actor runs the desk of the
 * plant. Finds the visitor by phone within the company (or creates them) and
 * refuses a blacklisted visitor.
 */
export async function createVisitorPass(tx: Tx, actor: GateActor, input: VisitorPassInput, now = new Date()) {
  const phone = normalisePhone(input.visitor.phone);
  if (!phone) throw new ApiError(400, "Enter the visitor's mobile number: 7 to 15 digits, no letters");
  if (input.validTo.getTime() <= input.expectedAt.getTime()) throw new ApiError(400, "The pass must end after the expected arrival");
  if (input.validTo.getTime() - input.expectedAt.getTime() > VISITOR_MAX_DAYS * 86400_000) throw new ApiError(400, `A visitor pass can last at most ${VISITOR_MAX_DAYS} days`);
  if (input.validTo.getTime() <= now.getTime()) throw new ApiError(400, "The pass would already be over");
  if (input.expectedAt.getTime() > now.getTime() + 90 * 86400_000) throw new ApiError(400, "Invite visitors at most 90 days ahead");
  if (input.approveNow && !input.walkIn) throw new ApiError(400, "Only a walk-in at the desk can be approved on the spot");

  const plant = await activePlant(tx, actor.companyId, input.locationId);
  const host = await tx.employee.findFirst({ where: { id: input.hostEmployeeId, companyId: actor.companyId, status: { not: "EXITED" } }, select: { id: true, firstName: true, lastName: true, employeeCode: true } });
  if (!host) throw new ApiError(404, "Host employee not found");

  // One visitor per phone number within the company, serialised so two desks cannot create twins.
  await lockKey(tx, `visitor:${actor.companyId}:${phone}`);
  const last4 = idLast4(input.visitor.idNumber);
  if (input.visitor.idNumber && !last4) throw new ApiError(400, "The ID number looks too short");
  let visitor: Visitor | null = await tx.visitor.findFirst({ where: { companyId: actor.companyId, phone }, orderBy: { createdAt: "asc" } });
  if (visitor?.blacklisted) {
    await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "VISITOR_BLOCKED", entity: "Visitor", entityId: visitor.id, meta: { locationId: plant.id, walkIn: input.walkIn } });
    throw new ApiError(403, "This visitor is not allowed on site. Contact HR or the security officer.");
  }
  const details = {
    name: input.visitor.name,
    organisation: input.visitor.organisation ?? null,
    ...(input.visitor.idType ? { idType: input.visitor.idType } : {}),
    ...(last4 ? { idNumberLast4: last4 } : {}),
  };
  visitor = visitor
    ? await tx.visitor.update({ where: { id: visitor.id }, data: { ...details, organisation: details.organisation ?? visitor.organisation } })
    : await tx.visitor.create({ data: { companyId: actor.companyId, phone, ...details } });

  const passNo = await nextPassNo(tx, actor.companyId, "VIS", (await companyClock(actor.companyId, tx, now)).year);
  const approvedOnSpot = input.walkIn && input.approveNow;
  let pass = await tx.visitorPass.create({
    data: {
      companyId: actor.companyId, locationId: plant.id, visitorId: visitor.id, hostEmployeeId: host.id, passNo,
      purpose: input.purpose, expectedAt: input.expectedAt, validTo: input.validTo,
      status: approvedOnSpot ? "APPROVED" : "PENDING",
      itemsJson: input.items.length ? (input.items as unknown as Prisma.InputJsonArray) : undefined,
      createdById: actor.sub,
    },
  });

  let approvalRequestId: string | null = null;
  if (!approvedOnSpot) {
    const label = visitor.organisation ? `${visitor.name} (${visitor.organisation})` : visitor.name;
    const approval = await startApproval(tx, {
      companyId: actor.companyId, module: "VISITOR_PASS", entityType: VISITOR_PASS_ENTITY, entityId: pass.id,
      title: `Visitor ${passNo}: ${label} to meet ${personName(host)} at ${plant.name} on ${isoDay(input.expectedAt)}`,
      requesterUserId: actor.sub, subjectEmployeeId: host.id, locationId: plant.id,
    });
    approvalRequestId = approval.id;
    pass = await tx.visitorPass.update({ where: { id: pass.id }, data: { approvalRequestId } });
  } else {
    await notifyEmployee(tx, actor.companyId, host.id, {
      type: "INFO", title: `Your visitor ${visitor.name} is at the ${plant.name} gate`, body: `Walk-in pass ${passNo}: ${input.purpose}`.slice(0, 200), link: GATE_LINK,
    });
  }
  await writeAudit({
    companyId: actor.companyId, userId: actor.sub, action: input.walkIn ? "VISITOR_WALK_IN" : "VISITOR_INVITED", entity: VISITOR_PASS_ENTITY, entityId: pass.id,
    meta: {
      passNo, visitorId: visitor.id, hostEmployeeId: host.id, locationId: plant.id, walkIn: input.walkIn,
      approvedOnSpot, approvalRequestId, expectedAt: input.expectedAt.toISOString(), validTo: input.validTo.toISOString(), items: input.items.length,
    },
  }, tx);
  return { pass, visitor };
}

/** VISITOR_PASS approval outcome (see src/lib/handlers/visitor-pass.ts). */
export async function applyVisitorDecision(tx: Tx, request: ApprovalRequest, outcome: "APPROVED" | "REJECTED" | "CANCELLED", now = new Date()) {
  if (request.entityType !== VISITOR_PASS_ENTITY) return;
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM VisitorPass WHERE id = ${request.entityId} AND companyId = ${request.companyId} FOR UPDATE`;
  if (!rows.length) return;
  const pass = await tx.visitorPass.findUniqueOrThrow({ where: { id: request.entityId } });
  // Already expired or withdrawn: the decision no longer changes the pass.
  if (pass.status !== "PENDING" || (pass.approvalRequestId && pass.approvalRequestId !== request.id)) return;
  const status: GatePassStatus = outcome === "APPROVED" && pass.validTo.getTime() < now.getTime() ? "EXPIRED" : outcome;
  await tx.visitorPass.update({ where: { id: pass.id }, data: { status } });
  await writeAudit({ companyId: pass.companyId, action: `VISITOR_PASS_${status}`, entity: VISITOR_PASS_ENTITY, entityId: pass.id, meta: { approvalRequestId: request.id, passNo: pass.passNo } }, tx);
  if (outcome === "CANCELLED") return;
  // The requester hears from the approval engine; a host invited on their behalf hears here.
  const hostUser = await tx.user.findFirst({ where: { companyId: pass.companyId, isActive: true, employee: { is: { id: pass.hostEmployeeId, companyId: pass.companyId } } }, select: { id: true } });
  if (hostUser && hostUser.id !== request.requesterUserId) {
    const visitor = await tx.visitor.findUniqueOrThrow({ where: { id: pass.visitorId }, select: { name: true } });
    await notifyUsers(tx, [hostUser.id], {
      type: "INFO", link: GATE_LINK,
      title: status === "APPROVED" ? `Visitor pass ${pass.passNo} approved: ${visitor.name}` : `Visitor pass ${pass.passNo} ${status === "EXPIRED" ? "expired before approval" : "rejected"}: ${visitor.name}`,
    });
  }
}

export async function checkInVisitor(tx: Tx, actor: GateActor, desk: DeskAccess, passId: string, input: { safetyBriefed: boolean; idType?: string; idNumber?: string }, now = new Date()) {
  const pass = await lockVisitorPass(tx, actor.companyId, passId);
  if (!deskCovers(desk, pass.locationId)) throw new ApiError(404, "Visitor pass not found");
  if (OPEN_STATUSES.includes(pass.status) && pass.validTo.getTime() < now.getTime()) {
    await tx.visitorPass.update({ where: { id: pass.id }, data: { status: "EXPIRED" } });
    throw new ApiError(409, "This pass has expired");
  }
  if (pass.status !== "APPROVED") throw new ApiError(409, passNotOpenMessage(pass.status, "visitor"));
  if (!visitorWindowOpen(pass, now)) throw new ApiError(409, `Check-in opens ${VISITOR_EARLY_MINUTES} minutes before the expected time`);
  if (!input.safetyBriefed) throw new ApiError(400, "Confirm the visitor received the safety briefing");
  const visitor = await tx.visitor.findUniqueOrThrow({ where: { id: pass.visitorId } });
  if (visitor.blacklisted) throw new ApiError(403, "This visitor is not allowed on site");
  const last4 = idLast4(input.idNumber);
  if (input.idNumber && !last4) throw new ApiError(400, "The ID number looks too short");
  if (last4 || input.idType) {
    await tx.visitor.update({ where: { id: visitor.id }, data: { ...(last4 ? { idNumberLast4: last4 } : {}), ...(input.idType ? { idType: input.idType } : {}) } });
  }
  const claimed = await tx.visitorPass.updateMany({ where: { id: pass.id, status: "APPROVED" }, data: { status: "CHECKED_IN", checkInAt: now, checkedInById: actor.sub, safetyBriefed: true } });
  if (claimed.count !== 1) throw new ApiError(409, "This pass changed; reload and try again");
  const plant = await tx.location.findUnique({ where: { id: pass.locationId }, select: { name: true } });
  await notifyEmployee(tx, actor.companyId, pass.hostEmployeeId, { type: "INFO", title: `${visitor.name} has checked in at ${plant?.name ?? "the gate"}`, body: `Pass ${pass.passNo}`, link: GATE_LINK });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "VISITOR_CHECKED_IN", entity: VISITOR_PASS_ENTITY, entityId: pass.id, meta: { passNo: pass.passNo, safetyBriefed: true, idCaptured: !!last4 } }, tx);
  return tx.visitorPass.findUniqueOrThrow({ where: { id: pass.id } });
}

export async function checkOutVisitor(tx: Tx, actor: GateActor, desk: DeskAccess, passId: string, input: { note?: string }, now = new Date()) {
  const pass = await lockVisitorPass(tx, actor.companyId, passId);
  if (!deskCovers(desk, pass.locationId)) throw new ApiError(404, "Visitor pass not found");
  if (pass.status !== "CHECKED_IN") throw new ApiError(409, "Only a visitor who is inside can be checked out");
  await tx.visitorPass.update({ where: { id: pass.id }, data: { status: "CHECKED_OUT", checkOutAt: now, checkedOutById: actor.sub } });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "VISITOR_CHECKED_OUT", entity: VISITOR_PASS_ENTITY, entityId: pass.id, meta: { passNo: pass.passNo, overstay: now > pass.validTo, note: input.note ?? null } }, tx);
  return tx.visitorPass.findUniqueOrThrow({ where: { id: pass.id } });
}

/**
 * Withdraw a pass before the visitor arrives: its creator, its host, ADMIN or
 * HR. A pass still waiting for approval is withdrawn through the approval
 * engine (only its requester or an ADMIN may do that).
 */
export async function cancelVisitorPass(tx: Tx, actor: GateActor & { role: Role }, passId: string, reason: string) {
  const pass = await lockVisitorPass(tx, actor.companyId, passId);
  const allowed = pass.createdById === actor.sub || (!!actor.employeeId && actor.employeeId === pass.hostEmployeeId) || actor.role === "ADMIN" || actor.role === "HR";
  if (!allowed) throw new ApiError(404, "Visitor pass not found");
  if (!OPEN_STATUSES.includes(pass.status)) throw new ApiError(409, "Only a pass that has not been used can be cancelled");
  if (pass.status === "PENDING" && pass.approvalRequestId) {
    const request = await tx.approvalRequest.findFirst({ where: { id: pass.approvalRequestId, companyId: actor.companyId }, select: { status: true, requesterUserId: true } });
    if (request?.status === "PENDING") {
      if (request.requesterUserId !== actor.sub && actor.role !== "ADMIN") throw new ApiError(403, "Only whoever raised this pass can withdraw it while it waits for approval");
      await cancelApproval(tx, { requestId: pass.approvalRequestId, session: actor, reason });
    }
  }
  await tx.visitorPass.updateMany({ where: { id: pass.id, status: { in: OPEN_STATUSES } }, data: { status: "CANCELLED" } });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "VISITOR_PASS_CANCELLED", entity: VISITOR_PASS_ENTITY, entityId: pass.id, meta: { passNo: pass.passNo, reason } }, tx);
  return tx.visitorPass.findUniqueOrThrow({ where: { id: pass.id } });
}

/** Block or unblock a visitor company-wide. Their open passes are cancelled when blocked. */
export async function setVisitorBlacklist(tx: Tx, actor: GateActor, visitorId: string, blacklisted: boolean, reason: string) {
  const visitor = await tx.visitor.findFirst({ where: { id: visitorId, companyId: actor.companyId } });
  if (!visitor) throw new ApiError(404, "Visitor not found");
  await tx.visitor.update({ where: { id: visitor.id }, data: { blacklisted } });
  let cancelled = 0;
  if (blacklisted) {
    // Approved passes are void at once; pending ones stay with their approval and can never be checked in.
    cancelled = (await tx.visitorPass.updateMany({ where: { companyId: actor.companyId, visitorId: visitor.id, status: "APPROVED" }, data: { status: "CANCELLED" } })).count;
  }
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: blacklisted ? "VISITOR_BLACKLISTED" : "VISITOR_UNBLOCKED", entity: "Visitor", entityId: visitor.id, meta: { reason, cancelledPasses: cancelled } }, tx);
  return { id: visitor.id, blacklisted, cancelledPasses: cancelled };
}

type VisitorPassRow = VisitorPass & { visitor: Visitor };

/** Display rows for visitor passes, with plant and host names; phones only where `seesContact`. */
export async function visitorPassViews(client: Client, actor: GateActor, desk: DeskAccess, rows: VisitorPassRow[], now = new Date()) {
  const [plants, hosts] = await Promise.all([
    client.location.findMany({ where: { companyId: actor.companyId, id: { in: [...new Set(rows.map((r) => r.locationId))] } }, select: { id: true, name: true } }),
    client.employee.findMany({ where: { companyId: actor.companyId, id: { in: [...new Set(rows.map((r) => r.hostEmployeeId))] } }, select: { id: true, employeeCode: true, firstName: true, lastName: true, department: { select: { name: true } } } }),
  ]);
  const access = await plantIdsFor(actor);
  const plantName = new Map(plants.map((p) => [p.id, p.name]));
  const hostOf = new Map(hosts.map((h) => [h.id, h]));
  return rows.map((row) => {
    const host = hostOf.get(row.hostEmployeeId);
    const contact = seesContact(actor, desk, row, access);
    return {
      id: row.id, passNo: row.passNo, status: row.status, statusLabel: GATE_STATUS_LABELS[row.status],
      purpose: row.purpose, expectedAt: row.expectedAt, validTo: row.validTo, safetyBriefed: row.safetyBriefed,
      items: Array.isArray(row.itemsJson) ? (row.itemsJson as unknown as VisitorItem[]) : [],
      checkInAt: row.checkInAt, checkOutAt: row.checkOutAt, createdAt: row.createdAt, approvalRequestId: row.approvalRequestId,
      plant: { id: row.locationId, name: plantName.get(row.locationId) ?? "Plant" },
      host: { id: row.hostEmployeeId, name: personName(host), code: host?.employeeCode ?? null, department: host?.department?.name ?? null },
      visitor: {
        id: row.visitor.id, name: row.visitor.name, organisation: row.visitor.organisation, idType: row.visitor.idType,
        idNumberLast4: row.visitor.idNumberLast4, blacklisted: row.visitor.blacklisted, phone: contact ? row.visitor.phone : null,
      },
      canCheckIn: row.status === "APPROVED" && visitorWindowOpen(row, now) && !row.visitor.blacklisted,
      overstay: row.status === "CHECKED_IN" && row.validTo.getTime() < now.getTime(),
      mine: row.createdById === actor.sub || (!!actor.employeeId && row.hostEmployeeId === actor.employeeId),
    };
  });
}

// ---------- Vehicle passes ----------

export interface VehiclePassInput {
  locationId: string;
  vehicleNo: string;
  vehicleType: (typeof VEHICLE_TYPES)[number];
  driverName: string;
  driverPhone?: string;
  transporter?: string;
  purpose: (typeof VEHICLE_PURPOSES)[number];
  material: MaterialLine[];
  expectedAt: Date;
  walkIn: boolean;
  approveNow: boolean;
}

async function lockVehiclePass(tx: Tx, companyId: string, passId: string): Promise<VehiclePass> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM VehiclePass WHERE id = ${passId} AND companyId = ${companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Vehicle pass not found");
  return tx.vehiclePass.findUniqueOrThrow({ where: { id: passId } });
}

/** Create a vehicle pass; the caller has checked desk access for a walk-in. */
export async function createVehiclePass(tx: Tx, actor: GateActor, input: VehiclePassInput, now = new Date()) {
  const vehicleNo = normaliseVehicleNo(input.vehicleNo);
  if (!vehicleNo) throw new ApiError(400, "Enter the vehicle registration number");
  const driverPhone = input.driverPhone ? normalisePhone(input.driverPhone) : null;
  if (input.driverPhone && !driverPhone) throw new ApiError(400, "Enter the driver's mobile number: 7 to 15 digits, no letters");
  if (vehicleValidTo(input.expectedAt).getTime() <= now.getTime()) throw new ApiError(400, "The expected time is too far in the past");
  if (input.expectedAt.getTime() > now.getTime() + 90 * 86400_000) throw new ApiError(400, "Request vehicle passes at most 90 days ahead");
  if (input.approveNow && !input.walkIn) throw new ApiError(400, "Only a vehicle at the gate can be approved on the spot");
  const plant = await activePlant(tx, actor.companyId, input.locationId);
  const passNo = await nextPassNo(tx, actor.companyId, "VEH", (await companyClock(actor.companyId, tx, now)).year);
  const approvedOnSpot = input.walkIn && input.approveNow;
  let pass = await tx.vehiclePass.create({
    data: {
      companyId: actor.companyId, locationId: plant.id, passNo, vehicleNo, vehicleType: input.vehicleType,
      driverName: input.driverName, driverPhone, transporter: input.transporter ?? null, purpose: input.purpose,
      materialJson: input.material.length ? (input.material as unknown as Prisma.InputJsonArray) : undefined,
      expectedAt: input.expectedAt, status: approvedOnSpot ? "APPROVED" : "PENDING", createdById: actor.sub,
    },
  });
  let approvalRequestId: string | null = null;
  if (!approvedOnSpot) {
    const approval = await startApproval(tx, {
      companyId: actor.companyId, module: "VEHICLE_PASS", entityType: VEHICLE_PASS_ENTITY, entityId: pass.id,
      title: `Vehicle ${passNo}: ${vehicleNo} (${input.purpose.toLowerCase()}${input.transporter ? `, ${input.transporter}` : ""}) at ${plant.name} on ${isoDay(input.expectedAt)}`,
      requesterUserId: actor.sub, locationId: plant.id,
    });
    approvalRequestId = approval.id;
    pass = await tx.vehiclePass.update({ where: { id: pass.id }, data: { approvalRequestId } });
  }
  await writeAudit({
    companyId: actor.companyId, userId: actor.sub, action: input.walkIn ? "VEHICLE_WALK_IN" : "VEHICLE_PASS_REQUESTED", entity: VEHICLE_PASS_ENTITY, entityId: pass.id,
    meta: { passNo, vehicleNo, purpose: input.purpose, locationId: plant.id, walkIn: input.walkIn, approvedOnSpot, approvalRequestId, materialLines: input.material.length },
  }, tx);
  return pass;
}

/** VEHICLE_PASS approval outcome (see src/lib/handlers/vehicle-pass.ts). */
export async function applyVehicleDecision(tx: Tx, request: ApprovalRequest, outcome: "APPROVED" | "REJECTED" | "CANCELLED", now = new Date()) {
  if (request.entityType !== VEHICLE_PASS_ENTITY) return;
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM VehiclePass WHERE id = ${request.entityId} AND companyId = ${request.companyId} FOR UPDATE`;
  if (!rows.length) return;
  const pass = await tx.vehiclePass.findUniqueOrThrow({ where: { id: request.entityId } });
  if (pass.status !== "PENDING" || (pass.approvalRequestId && pass.approvalRequestId !== request.id)) return;
  const status: GatePassStatus = outcome === "APPROVED" && vehicleValidTo(pass.expectedAt).getTime() < now.getTime() ? "EXPIRED" : outcome;
  await tx.vehiclePass.update({ where: { id: pass.id }, data: { status } });
  await writeAudit({ companyId: pass.companyId, action: `VEHICLE_PASS_${status}`, entity: VEHICLE_PASS_ENTITY, entityId: pass.id, meta: { approvalRequestId: request.id, passNo: pass.passNo } }, tx);
}

const weightValue = (kg: number | undefined) => (kg == null ? undefined : Math.round(kg * 100) / 100);

export async function vehicleGateIn(tx: Tx, actor: GateActor, desk: DeskAccess, passId: string, input: { weightKg?: number }, now = new Date()) {
  const pass = await lockVehiclePass(tx, actor.companyId, passId);
  if (!deskCovers(desk, pass.locationId)) throw new ApiError(404, "Vehicle pass not found");
  if (OPEN_STATUSES.includes(pass.status) && vehicleValidTo(pass.expectedAt).getTime() < now.getTime()) {
    await tx.vehiclePass.update({ where: { id: pass.id }, data: { status: "EXPIRED" } });
    throw new ApiError(409, "This pass has expired");
  }
  if (pass.status !== "APPROVED") throw new ApiError(409, passNotOpenMessage(pass.status, "vehicle"));
  if (!vehicleWindowOpen(pass, now)) throw new ApiError(409, `Gate entry opens ${VEHICLE_EARLY_HOURS} hours before the expected time`);
  const claimed = await tx.vehiclePass.updateMany({ where: { id: pass.id, status: "APPROVED" }, data: { status: "CHECKED_IN", inAt: now, checkedInById: actor.sub, inWeightKg: weightValue(input.weightKg) } });
  if (claimed.count !== 1) throw new ApiError(409, "This pass changed; reload and try again");
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "VEHICLE_GATE_IN", entity: VEHICLE_PASS_ENTITY, entityId: pass.id, meta: { passNo: pass.passNo, vehicleNo: pass.vehicleNo, weightKg: input.weightKg ?? null } }, tx);
  return tx.vehiclePass.findUniqueOrThrow({ where: { id: pass.id } });
}

export async function vehicleGateOut(tx: Tx, actor: GateActor, desk: DeskAccess, passId: string, input: { weightKg?: number }, now = new Date()) {
  const pass = await lockVehiclePass(tx, actor.companyId, passId);
  if (!deskCovers(desk, pass.locationId)) throw new ApiError(404, "Vehicle pass not found");
  if (pass.status !== "CHECKED_IN") throw new ApiError(409, "Only a vehicle that is inside can go out");
  await tx.vehiclePass.update({ where: { id: pass.id }, data: { status: "CHECKED_OUT", outAt: now, checkedOutById: actor.sub, outWeightKg: weightValue(input.weightKg) } });
  const net = netWeight(pass.inWeightKg, weightValue(input.weightKg));
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "VEHICLE_GATE_OUT", entity: VEHICLE_PASS_ENTITY, entityId: pass.id, meta: { passNo: pass.passNo, vehicleNo: pass.vehicleNo, weightKg: input.weightKg ?? null, netKg: net } }, tx);
  return tx.vehiclePass.findUniqueOrThrow({ where: { id: pass.id } });
}

export async function cancelVehiclePass(tx: Tx, actor: GateActor & { role: Role }, passId: string, reason: string) {
  const pass = await lockVehiclePass(tx, actor.companyId, passId);
  if (pass.createdById !== actor.sub && actor.role !== "ADMIN" && actor.role !== "HR") throw new ApiError(404, "Vehicle pass not found");
  if (!OPEN_STATUSES.includes(pass.status)) throw new ApiError(409, "Only a pass that has not been used can be cancelled");
  if (pass.status === "PENDING" && pass.approvalRequestId) {
    const request = await tx.approvalRequest.findFirst({ where: { id: pass.approvalRequestId, companyId: actor.companyId }, select: { status: true, requesterUserId: true } });
    if (request?.status === "PENDING") {
      if (request.requesterUserId !== actor.sub && actor.role !== "ADMIN") throw new ApiError(403, "Only whoever raised this pass can withdraw it while it waits for approval");
      await cancelApproval(tx, { requestId: pass.approvalRequestId, session: actor, reason });
    }
  }
  await tx.vehiclePass.updateMany({ where: { id: pass.id, status: { in: OPEN_STATUSES } }, data: { status: "CANCELLED" } });
  await writeAudit({ companyId: actor.companyId, userId: actor.sub, action: "VEHICLE_PASS_CANCELLED", entity: VEHICLE_PASS_ENTITY, entityId: pass.id, meta: { passNo: pass.passNo, reason } }, tx);
  return tx.vehiclePass.findUniqueOrThrow({ where: { id: pass.id } });
}

export async function vehiclePassViews(client: Client, actor: GateActor, desk: DeskAccess, rows: VehiclePass[], now = new Date()) {
  const plants = await client.location.findMany({ where: { companyId: actor.companyId, id: { in: [...new Set(rows.map((r) => r.locationId))] } }, select: { id: true, name: true } });
  const plantName = new Map(plants.map((p) => [p.id, p.name]));
  const access = await plantIdsFor(actor);
  const num = (value: Prisma.Decimal | null) => (value == null ? null : Number(value.toString()));
  return rows.map((row) => ({
    id: row.id, passNo: row.passNo, status: row.status, statusLabel: GATE_STATUS_LABELS[row.status],
    vehicleNo: row.vehicleNo, vehicleType: row.vehicleType, driverName: row.driverName,
    driverPhone: seesContact(actor, desk, row, access) ? row.driverPhone : null, transporter: row.transporter, purpose: row.purpose,
    material: Array.isArray(row.materialJson) ? (row.materialJson as unknown as MaterialLine[]) : [],
    expectedAt: row.expectedAt, validTo: vehicleValidTo(row.expectedAt), inAt: row.inAt, outAt: row.outAt,
    inWeightKg: num(row.inWeightKg), outWeightKg: num(row.outWeightKg), netWeightKg: netWeight(row.inWeightKg, row.outWeightKg),
    approvalRequestId: row.approvalRequestId, createdAt: row.createdAt,
    plant: { id: row.locationId, name: plantName.get(row.locationId) ?? "Plant" },
    canGateIn: row.status === "APPROVED" && vehicleWindowOpen(row, now),
    mine: row.createdById === actor.sub,
  }));
}
