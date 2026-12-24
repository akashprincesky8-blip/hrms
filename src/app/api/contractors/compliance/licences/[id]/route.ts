import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { requireModule } from "@/lib/modules";
import { assertLicencePlant, deleteLicence, licenceFields, licencePlantWhere, requireComplianceStaff, updateLicence, verifyLicence } from "@/lib/contractor-compliance";

/** 404 unless the licence exists in the company and lies inside the caller's plants. */
async function visibleLicence(session: Parameters<typeof licencePlantWhere>[0], id: string) {
  const found = await db.contractorLicence.findFirst({ where: { id, companyId: session.companyId, AND: [await licencePlantWhere(session)] }, select: { id: true } });
  if (!found) throw new ApiError(404, "Licence not found");
}

type Ctx = { params: Promise<{ id: string }> };

const patchSchema = z.object(licenceFields).partial().refine((value) => Object.keys(value).length > 0, "Change at least one field");

/** Edit a licence (clears its verification). */
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  await requireModule(session.companyId);
  await requireComplianceStaff(session, "view");
  const { id } = await ctx.params;
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the licence details"));
  await visibleLicence(session, id);
  await assertLicencePlant(session, parsed.data.locationId, "Plant");
  const licence = await db.$transaction((tx) => updateLicence(tx, session, id, parsed.data));
  return Response.json({ licence });
});

/** { action: "verify" } — contractors.compliance only. */
export const POST = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  await requireModule(session.companyId);
  await requireComplianceStaff(session, "verify");
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => null)) as { action?: unknown } | null;
  if (body?.action !== "verify") return jsonError("Unknown action");
  await visibleLicence(session, id);
  const licence = await db.$transaction((tx) => verifyLicence(tx, session, id));
  return Response.json({ licence });
});

export const DELETE = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  await requireModule(session.companyId);
  await requireComplianceStaff(session, "view");
  const { id } = await ctx.params;
  await visibleLicence(session, id);
  await db.$transaction((tx) => deleteLicence(tx, session, id));
  return Response.json({ ok: true });
});
