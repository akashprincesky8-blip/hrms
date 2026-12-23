import { z } from "zod";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { requireModule } from "@/lib/modules";
import { deleteLicence, licenceFields, requireComplianceStaff, updateLicence, verifyLicence } from "@/lib/contractor-compliance";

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
  const licence = await db.$transaction((tx) => verifyLicence(tx, session, id));
  return Response.json({ licence });
});

export const DELETE = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  await requireModule(session.companyId);
  await requireComplianceStaff(session, "view");
  const { id } = await ctx.params;
  await db.$transaction((tx) => deleteLicence(tx, session, id));
  return Response.json({ ok: true });
});
