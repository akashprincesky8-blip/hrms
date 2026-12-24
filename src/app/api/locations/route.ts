import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { INDIAN_STATES, lockPlants, normalizeStateCode } from "@/lib/plant-scope";
import { minWagePayload } from "@/lib/statutory-rules";
import { requirePermission } from "@/lib/permissions";
import { publicLocation } from "./_lib";

/**
 * Work locations = the plant master (plants, offices, warehouses, sites).
 * Employees are assigned to one; when "Reject punches outside an assigned
 * location geo-fence" is on, the mobile check-in must be within
 * `geoFenceRadiusM` of these coordinates. Coordinates and statutory
 * registrations are visible to ADMIN/HR only.
 *
 * Plant fields are all optional so older clients (name/address/geo only)
 * keep working: `code` is unique per company, `state` is an Indian state/UT
 * code, `headEmployeeId` must be a current employee of this company.
 */

type Tx = Prisma.TransactionClient;

const optionalText = (max: number) => z.string().trim().max(max).optional().nullable();
const registration = z.string().trim().toUpperCase().regex(/^[A-Z0-9/-]{3,30}$/, "Registration numbers use letters, digits, / or - (3–30 characters)").optional().nullable().or(z.literal(""));

const plantFields = {
  address: optionalText(300),
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{1,20}$/, "Plant code uses letters, digits, - or _ (up to 20)").optional().nullable().or(z.literal("")),
  kind: z.enum(["PLANT", "OFFICE", "WAREHOUSE", "SITE"]).optional(),
  state: z.string().trim().optional().nullable().or(z.literal("")),
  headEmployeeId: z.string().min(1).optional().nullable().or(z.literal("")),
  pfEstablishmentCode: registration,
  esiEmployerCode: registration,
  factoryLicenceNo: optionalText(60),
  factoryLicenceValidTo: dateOnlySchema.optional().nullable().or(z.literal("")),
  ptRegistrationNo: registration,
  lwfRegistrationNo: registration,
  // Must match the industry / zone of a published MIN_WAGE rule row (compared case-insensitively).
  minWageIndustry: optionalText(200),
  minWageZone: optionalText(100),
  isActive: z.boolean().optional(),
};

const bodySchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    geoLat: z.number().min(-90).max(90).optional().nullable(),
    geoLng: z.number().min(-180).max(180).optional().nullable(),
    geoFenceRadiusM: z.number().int().min(25).max(5000).default(200),
    ...plantFields,
  })
  .refine((d) => (d.geoLat == null) === (d.geoLng == null), { message: "Latitude and longitude must be given together", path: ["geoLng"] });

const patchSchema = z
  .object({
    name: z.string().trim().min(2).max(120).optional(),
    geoLat: z.number().min(-90).max(90).optional().nullable(),
    geoLng: z.number().min(-180).max(180).optional().nullable(),
    geoFenceRadiusM: z.number().int().min(25).max(5000).optional(),
    ...plantFields,
  })
  .refine((d) => (d.geoLat === undefined) === (d.geoLng === undefined) && (d.geoLat === null) === (d.geoLng === null), { message: "Latitude and longitude must be given together", path: ["geoLng"] });

type PlantInput = Partial<z.infer<typeof bodySchema>>;
const PLANT_KEYS = ["code", "kind", "state", "headEmployeeId", "pfEstablishmentCode", "esiEmployerCode", "factoryLicenceNo", "factoryLicenceValidTo", "ptRegistrationNo", "lwfRegistrationNo", "minWageIndustry", "minWageZone", "isActive"] as const;

/** Validate plant fields against the company and turn them into Prisma data (only keys that were sent). */
async function plantData(tx: Tx, companyId: string, existing: { id: string; headEmployeeId: string | null } | null, d: PlantInput): Promise<Partial<Prisma.LocationUncheckedCreateInput>> {
  const data: Partial<Prisma.LocationUncheckedCreateInput> = {};
  const blank = (value: string | null | undefined) => (value === undefined ? undefined : value ? value : null);
  if (d.code !== undefined) {
    const code = blank(d.code);
    if (code) {
      const clash = await tx.location.findFirst({ where: { companyId, code: { equals: code, mode: "insensitive" }, ...(existing ? { id: { not: existing.id } } : {}) }, select: { id: true } });
      if (clash) throw new ApiError(409, `Plant code ${code} is already used by another location`);
    }
    data.code = code;
  }
  if (d.state !== undefined) {
    if (d.state) {
      const state = normalizeStateCode(d.state);
      if (!state) throw new ApiError(400, "State must be an Indian state or union-territory code such as MH or KA");
      data.state = state;
    } else data.state = null;
  }
  if (d.headEmployeeId !== undefined) {
    const headEmployeeId = blank(d.headEmployeeId);
    // An unchanged head is not re-checked, so other fields stay editable after the head exits.
    if (headEmployeeId && headEmployeeId !== existing?.headEmployeeId) {
      const head = await tx.employee.findFirst({ where: { id: headEmployeeId, companyId }, select: { status: true } });
      if (!head) throw new ApiError(400, "The plant head must be an employee of this company");
      if (head.status === "EXITED") throw new ApiError(400, "The plant head has exited; choose a current employee");
    }
    data.headEmployeeId = headEmployeeId;
  }
  if (d.factoryLicenceValidTo !== undefined) data.factoryLicenceValidTo = d.factoryLicenceValidTo ? parseDateOnly(d.factoryLicenceValidTo) : null;
  if (d.kind !== undefined) data.kind = d.kind;
  if (d.isActive !== undefined) data.isActive = d.isActive;
  for (const key of ["pfEstablishmentCode", "esiEmployerCode", "factoryLicenceNo", "ptRegistrationNo", "lwfRegistrationNo", "minWageIndustry", "minWageZone"] as const) {
    if (d[key] !== undefined) data[key] = blank(d[key]);
  }
  return data;
}


/**
 * Distinct industries and zones named in the company's PUBLISHED minimum-wage
 * rules, offered as suggestions so a plant's values match a rule row.
 */
async function minWageOptions(companyId: string) {
  const rules = await db.statutoryRule.findMany({ where: { companyId, kind: "MIN_WAGE", status: "PUBLISHED" }, select: { payloadJson: true }, take: 200 });
  const industries = new Map<string, string>();
  const zones = new Map<string, string>();
  for (const rule of rules) {
    const parsed = minWagePayload.safeParse(rule.payloadJson);
    if (!parsed.success) continue;
    for (const row of parsed.data.rates) {
      const industry = row.industry.trim(); const zone = row.zone.trim();
      if (industry && !industries.has(industry.toLowerCase())) industries.set(industry.toLowerCase(), industry);
      if (zone && !zones.has(zone.toLowerCase())) zones.set(zone.toLowerCase(), zone);
    }
  }
  const sorted = (m: Map<string, string>) => [...m.values()].sort((a, b) => a.localeCompare(b));
  return { industries: sorted(industries), zones: sorted(zones) };
}

/** Staff roles only: labour-provider logins have their own portal and no use for the plant master. */
const STAFF = ["ADMIN", "HR", "MANAGER", "EMPLOYEE"] as const;

/** plants.manage (ADMIN/HR by default). */
async function plantsSession() {
  const session = await requireAuth([...STAFF]);
  await requirePermission(session, "plants.manage", "COMPANY");
  return session;
}

export const GET = handle(async () => {
  const session = await requireAuth([...STAFF]);
  const canSeeCoords = ["ADMIN", "HR"].includes(session.role);
  const locations = await db.location.findMany({
    where: { companyId: session.companyId },
    include: { _count: { select: { employees: true, userAccess: true } } },
    orderBy: { name: "asc" },
    take: 500,
  });
  const headIds = [...new Set(locations.map((l) => l.headEmployeeId).filter((id): id is string => !!id))];
  const heads = headIds.length
    ? await db.employee.findMany({ where: { id: { in: headIds }, companyId: session.companyId }, select: { id: true, employeeCode: true, firstName: true, lastName: true, status: true } })
    : [];
  const headById = new Map(heads.map((h) => [h.id, h]));
  return Response.json({
    locations: locations.map(({ _count, geoLat, geoLng, ...rest }) => {
      const head = rest.headEmployeeId ? headById.get(rest.headEmployeeId) : undefined;
      return {
        ...(canSeeCoords ? rest : publicLocation(rest)),
        headEmployee: head ? { id: head.id, employeeCode: head.employeeCode, name: `${head.firstName} ${head.lastName}`, status: head.status } : null,
        employeeCount: _count.employees,
        hasGeoFence: geoLat != null && geoLng != null,
        ...(canSeeCoords ? { geoLat, geoLng, userAccessCount: _count.userAccess } : {}),
      };
    }),
    states: INDIAN_STATES.map(([code, name]) => ({ code, name })),
    ...(canSeeCoords ? { minWageOptions: await minWageOptions(session.companyId) } : {}),
  });
});

export const POST = handle(async (req: Request) => {
  const session = await plantsSession();
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid location"));
  const d = parsed.data;
  const exists = await db.location.findUnique({ where: { companyId_name: { companyId: session.companyId, name: d.name } } });
  if (exists) return jsonError("A location with this name already exists", 409);
  const location = await db.$transaction(async (tx) => {
    await lockPlants(tx, session.companyId);
    const plant = await plantData(tx, session.companyId, null, d);
    const location = await tx.location.create({
      data: {
        companyId: session.companyId, name: d.name, address: d.address || null, geoLat: d.geoLat ?? null, geoLng: d.geoLng ?? null, geoFenceRadiusM: d.geoFenceRadiusM,
        ...plant,
      },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LOCATION_CREATED", entity: "Location", entityId: location.id, meta: { name: d.name, geoFence: d.geoLat != null, code: location.code, kind: location.kind, state: location.state, minWageIndustry: location.minWageIndustry, minWageZone: location.minWageZone } }, tx);
    return location;
  });
  return Response.json({ location }, { status: 201 });
});

async function findOwn(companyId: string, id: string | null) {
  if (!id) return null;
  const location = await db.location.findUnique({ where: { id }, include: { _count: { select: { employees: true } } } });
  return location && location.companyId === companyId ? location : null;
}

export const PATCH = handle(async (req: Request) => {
  const session = await plantsSession();
  const existing = await findOwn(session.companyId, new URL(req.url).searchParams.get("id"));
  if (!existing) return jsonError("Location not found", 404);
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid location"));
  const d = parsed.data;
  if (d.name && d.name !== existing.name) {
    const clash = await db.location.findUnique({ where: { companyId_name: { companyId: session.companyId, name: d.name } } });
    if (clash) return jsonError("A location with this name already exists", 409);
  }
  const location = await db.$transaction(async (tx) => {
    await lockPlants(tx, session.companyId);
    const plant = await plantData(tx, session.companyId, existing, d);
    const location = await tx.location.update({
      where: { id: existing.id },
      data: {
        ...(d.name !== undefined ? { name: d.name } : {}),
        ...(d.address !== undefined ? { address: d.address || null } : {}),
        ...(d.geoLat !== undefined ? { geoLat: d.geoLat, geoLng: d.geoLng } : {}),
        ...(d.geoFenceRadiusM !== undefined ? { geoFenceRadiusM: d.geoFenceRadiusM } : {}),
        ...plant,
      },
    });
    const changed = PLANT_KEYS.filter((key) => d[key] !== undefined);
    const before = Object.fromEntries(changed.map((key) => [key, existing[key]]));
    const after = Object.fromEntries(changed.map((key) => [key, location[key]]));
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LOCATION_UPDATED", entity: "Location", entityId: location.id, meta: { fields: Object.keys(d), before, after } }, tx);
    return location;
  });
  return Response.json({ location });
});

/** Records that keep a plant's history; a plant they point at is deactivated, not deleted. */
const IN_USE: [keyof Prisma.LocationCountOutputType, string][] = [
  ["payslips", "payslip(s)"], ["safetyIncidents", "safety incident(s)"], ["devices", "punch device(s)"], ["canteenMeals", "canteen meal(s)"],
  ["departments", "department(s)"], ["shiftTypes", "shift type(s)"], ["plantHolidays", "plant holiday(s)"],
];

export const DELETE = handle(async (req: Request) => {
  const session = await plantsSession();
  const existing = await findOwn(session.companyId, new URL(req.url).searchParams.get("id"));
  if (!existing) return jsonError("Location not found", 404);
  if (existing._count.employees > 0) {
    return jsonError(`${existing._count.employees} employee(s) are assigned to ${existing.name}; move them to another location first`, 409);
  }
  await db.$transaction(async (tx) => {
    await lockPlants(tx, session.companyId);
    // Deleting a plant would cascade away users' plant access; a user limited
    // to only this plant would then see every plant. Make the admin decide.
    const access = await tx.userPlantAccess.count({ where: { locationId: existing.id } });
    if (access) throw new ApiError(409, `${access} user(s) are limited to ${existing.name}; change their plant access first`);
    // Payslips, incidents, devices, meals, departments, shifts and plant
    // holidays would lose (or block on) their plant: keep it, deactivated.
    const counts = await tx.location.findUniqueOrThrow({ where: { id: existing.id }, select: { _count: { select: Object.fromEntries(IN_USE.map(([key]) => [key, true])) as Record<string, true> } } });
    const used = IN_USE.filter(([key]) => ((counts._count as Record<string, number>)[key] ?? 0) > 0)
      .map(([key, label]) => `${(counts._count as Record<string, number>)[key]} ${label}`);
    if (used.length) throw new ApiError(409, `${existing.name} is still used by ${used.join(", ")}; deactivate it instead of deleting it`);
    await tx.location.delete({ where: { id: existing.id } }).catch((error: unknown) => {
      if ((error as { code?: string }).code === "P2003") throw new ApiError(409, `${existing.name} is still in use; deactivate it instead of deleting it`);
      throw error;
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LOCATION_DELETED", entity: "Location", entityId: existing.id, meta: { name: existing.name } }, tx);
  });
  return Response.json({ ok: true });
});
