import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import {
  ASSET_CONDITIONS, ASSET_STATUSES, ASSET_STATUS_LABELS, DEPRECIATION_METHODS, RETURN_CONDITIONS,
  allowedLocationIds, assetInputError, assetInputSchema, assetWhere, bookValue, loadAssetPolicy,
} from "@/lib/assets";
import { companyDay } from "@/lib/lifecycle";
import { permissionScope, requirePermission } from "@/lib/permissions";

const day = (value: string) => new Date(`${value}T00:00:00.000Z`);

/**
 * Asset register. GET: assets in the session's assets.view scope (plants for
 * HR / ADMIN, issued-to-me / my team for managers and employees) with the
 * current issue and today's book value. POST: register an asset
 * (assets.manage, at an allowed plant).
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const viewScope = await requirePermission(session, "assets.view");
  const manageScope = await permissionScope(session, "assets.manage");
  const params = new URL(req.url).searchParams;
  const status = params.get("status");
  const q = params.get("q")?.trim();
  const where: Prisma.AssetWhereInput = {
    AND: [
      await assetWhere(session, viewScope),
      ...(status && (ASSET_STATUSES as readonly string[]).includes(status) ? [{ status }] : []),
      ...(q ? [{ OR: [{ name: { contains: q, mode: "insensitive" as const } }, { assetTag: { contains: q, mode: "insensitive" as const } }, { serialNumber: { contains: q, mode: "insensitive" as const } }, { category: { contains: q, mode: "insensitive" as const } }] }] : []),
    ],
  };
  const [rows, today, { policy, source }] = await Promise.all([
    db.asset.findMany({
      where,
      include: { assignments: { where: { returnedAt: null }, include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } } } } },
      orderBy: [{ name: "asc" }, { createdAt: "asc" }],
      take: 1000,
    }),
    companyDay(session.companyId),
    loadAssetPolicy(db, session.companyId),
  ]);
  const canManage = manageScope !== "NONE";
  const allowed = canManage ? await allowedLocationIds(session, manageScope) : [];
  const locations = await db.location.findMany({
    where: { companyId: session.companyId, ...(allowed ? { id: { in: allowed } } : {}) },
    select: { id: true, name: true }, orderBy: { name: "asc" },
  });
  const locationName = new Map(locations.map((l) => [l.id, l.name]));
  return Response.json({
    assets: rows.map((a) => {
      const current = a.assignments[0];
      const bv = bookValue(a, today, { wdvResidualPercent: policy.wdvResidualPercent });
      return {
        id: a.id, name: a.name, category: a.category, assetTag: a.assetTag, serialNumber: a.serialNumber,
        purchaseDate: a.purchaseDate?.toISOString().slice(0, 10) ?? null, purchaseCost: a.purchaseCost == null ? null : Number(a.purchaseCost),
        depreciationMethod: a.depreciationMethod, usefulLifeMonths: a.usefulLifeMonths, salvageValue: a.salvageValue == null ? null : Number(a.salvageValue),
        status: a.status, statusLabel: ASSET_STATUS_LABELS[a.status as keyof typeof ASSET_STATUS_LABELS] ?? a.status, condition: a.condition,
        locationId: a.locationId, location: a.locationId ? locationName.get(a.locationId) ?? null : null,
        bookValue: bv.value, bookValueWorking: bv.working,
        current: current ? {
          id: current.id, assignedAt: current.assignedAt, dueBackOn: current.dueBackOn?.toISOString().slice(0, 10) ?? null,
          conditionAtIssue: current.conditionAtIssue ?? current.condition, acknowledgedAt: current.acknowledgedAt,
          employee: { id: current.employee.id, employeeCode: current.employee.employeeCode, name: `${current.employee.firstName} ${current.employee.lastName}`.trim() },
        } : null,
      };
    }),
    locations: canManage ? locations : [],
    canManage,
    policy, policySource: source,
    options: { statuses: ASSET_STATUSES, conditions: ASSET_CONDITIONS, returnConditions: RETURN_CONDITIONS, methods: DEPRECIATION_METHODS },
  }, { headers: { "Cache-Control": "private, no-store" } });
});

export const POST = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "assets.manage", "PLANT");
  const parsed = assetInputSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the asset details"));
  const d = parsed.data;
  const today = await companyDay(session.companyId);
  const invalid = assetInputError(d, today);
  if (invalid) return jsonError(invalid);
  const allowed = await allowedLocationIds(session, scope);
  if (allowed && !d.locationId) return jsonError("Choose the plant the asset belongs to");
  if (d.locationId) {
    const location = await db.location.findFirst({ where: { id: d.locationId, companyId: session.companyId }, select: { id: true } });
    if (!location || (allowed && !allowed.includes(location.id))) return jsonError("Plant not found", 404);
  }
  const asset = await db.$transaction(async (tx) => {
    if (d.assetTag) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`asset-tag:${session.companyId}`}))`;
      if (await tx.asset.count({ where: { companyId: session.companyId, assetTag: { equals: d.assetTag, mode: "insensitive" } } }))
        throw new ApiError(409, "That asset tag is already in use");
    }
    const created = await tx.asset.create({
      data: {
        companyId: session.companyId, name: d.name, category: d.category, assetTag: d.assetTag, serialNumber: d.serialNumber,
        purchaseDate: d.purchaseDate ? day(d.purchaseDate) : null, purchaseCost: d.purchaseCost ?? null,
        depreciationMethod: d.depreciationMethod, usefulLifeMonths: d.usefulLifeMonths ?? null, salvageValue: d.salvageValue ?? null,
        locationId: d.locationId ?? null, condition: d.condition ?? "NEW", status: "IN_STOCK", isAssigned: false,
      },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "ASSET_CREATED", entity: "Asset", entityId: created.id, meta: { name: d.name, assetTag: d.assetTag, locationId: d.locationId ?? null } }, tx);
    return created;
  });
  return Response.json({ asset: { id: asset.id } }, { status: 201 });
});
