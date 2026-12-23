import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { permissionScope } from "@/lib/permissions";
import { plantIdsFor, scopedEmployeeWhere } from "@/lib/plant-scope";
import { DATE_ONLY_RE } from "@/lib/utils";
import {
  VISITOR_DEFAULT_HOURS, companyClock, createVisitorPass, deskAccess, deskCovers, expireVisitorPasses, itemsSchema, normalisePhone,
  visitorPassViews, visitorSchema,
} from "@/lib/gate";
import "@/lib/handlers/visitor-pass";

/**
 * Visitor passes.
 *
 * GET ?view=mine (default)  passes I raised or am the host of
 * GET ?view=desk&date=&locationId=  the security desk's day at its plants:
 *     everyone expected that day, everyone inside now, everyone who left that day
 * GET ?view=lookup&phone=   desk only: a returning visitor by phone
 * POST  invite (gate.visitors.invite) or walk-in at the desk (gate.security)
 */

const include = { visitor: true } as const;

export const GET = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const url = new URL(req.url);
  const view = url.searchParams.get("view") || "mine";
  const desk = await deskAccess(session);
  await expireVisitorPasses(db, session.companyId);

  if (view === "lookup") {
    if (!desk) return jsonError("You do not have permission for this action", 403);
    const phone = normalisePhone(url.searchParams.get("phone") ?? "");
    if (!phone) return jsonError("Enter a mobile number");
    const visitor = await db.visitor.findFirst({
      where: { companyId: session.companyId, phone }, orderBy: { createdAt: "asc" },
      select: { id: true, name: true, organisation: true, idType: true, idNumberLast4: true, blacklisted: true, passes: { orderBy: { expectedAt: "desc" }, take: 1, select: { expectedAt: true } } },
    });
    return Response.json({ visitor: visitor ? { ...visitor, passes: undefined, lastVisit: visitor.passes[0]?.expectedAt ?? null } : null });
  }

  if (view === "desk") {
    if (!desk) return jsonError("You do not have permission for this action", 403);
    const date = url.searchParams.get("date") || undefined;
    if (date && !DATE_ONLY_RE.test(date)) return jsonError("Date must be in YYYY-MM-DD format");
    const locationId = url.searchParams.get("locationId") || "";
    if (locationId && !deskCovers(desk, locationId)) return jsonError("Plant not found", 404);
    const clock = await companyClock(session.companyId, db, new Date(), date);
    const plants = locationId ? [locationId] : desk.plants;
    const rows = await db.visitorPass.findMany({
      where: {
        companyId: session.companyId,
        ...(plants ? { locationId: { in: plants } } : {}),
        OR: [
          { status: "CHECKED_IN" },
          { expectedAt: { lt: clock.dayEnd }, validTo: { gte: clock.dayStart } },
          { checkOutAt: { gte: clock.dayStart, lt: clock.dayEnd } },
        ],
      },
      include, orderBy: { expectedAt: "asc" }, take: 500,
    });
    return Response.json({ date: clock.day, passes: await visitorPassViews(db, session, desk, rows) });
  }

  const mine: Prisma.VisitorPassWhereInput[] = [{ createdById: session.sub }];
  if (session.employeeId) mine.push({ hostEmployeeId: session.employeeId });
  const rows = await db.visitorPass.findMany({ where: { companyId: session.companyId, OR: mine }, include, orderBy: { createdAt: "desc" }, take: 200 });
  return Response.json({ passes: await visitorPassViews(db, session, desk, rows) });
});

const instant = z.string().datetime({ offset: true }).transform((value) => new Date(value));
const schema = z.object({
  visitor: visitorSchema,
  locationId: z.string().min(1).max(64),
  hostEmployeeId: z.string().min(1).max(64).optional(),
  purpose: z.string().trim().min(3, "Give the purpose of the visit").max(300),
  expectedAt: instant.optional(),
  validTo: instant.optional(),
  items: itemsSchema,
  walkIn: z.boolean().default(false),
  approveNow: z.boolean().default(false),
});

export const POST = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the visitor details"));
  const d = parsed.data;
  const now = new Date();
  const desk = await deskAccess(session);
  const inviteScope = await permissionScope(session, "gate.visitors.invite");

  if (d.walkIn) {
    if (!deskCovers(desk, d.locationId)) return jsonError("You do not run the security desk of this plant", 403);
  } else {
    if (inviteScope === "NONE") return jsonError("You do not have permission for this action", 403);
    if (!d.expectedAt) return jsonError("Choose when the visitor is expected");
    const plantIds = await plantIdsFor(session);
    if (plantIds && !plantIds.includes(d.locationId)) return jsonError("Plant not found", 404);
  }
  if (d.approveNow && !d.walkIn) return jsonError("Only a walk-in at the desk can be approved on the spot");

  const hostEmployeeId = d.hostEmployeeId ?? session.employeeId ?? null;
  if (!hostEmployeeId) return jsonError("Choose the employee the visitor will meet");
  const withinInvite = inviteScope !== "NONE"
    ? await db.employee.count({ where: { AND: [{ id: hostEmployeeId, companyId: session.companyId }, await scopedEmployeeWhere(session, inviteScope)] } })
    : 0;
  // The desk may name any current employee as the host of a walk-in.
  if (!withinInvite && !d.walkIn) return jsonError("You can only invite visitors for yourself", 403);

  const expectedAt = d.expectedAt ?? now;
  const validTo = d.validTo ?? new Date(expectedAt.getTime() + VISITOR_DEFAULT_HOURS * 3600_000);
  const { pass } = await db.$transaction((tx) => createVisitorPass(tx, session, {
    visitor: d.visitor, locationId: d.locationId, hostEmployeeId, purpose: d.purpose, expectedAt, validTo,
    items: d.items, walkIn: d.walkIn, approveNow: d.approveNow,
  }, now));
  const row = await db.visitorPass.findUniqueOrThrow({ where: { id: pass.id }, include });
  return Response.json({ pass: (await visitorPassViews(db, session, desk, [row]))[0] }, { status: 201 });
});
