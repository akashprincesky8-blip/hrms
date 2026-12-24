import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { gstinProblem } from "@/lib/billing";
import { requirePermission } from "@/lib/permissions";

type Ctx = { params: Promise<{ id: string }> };

const patchSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  type: z.enum(["CUSTOMER", "VENDOR"]).optional(),
  gstin: z.string().max(15).optional().nullable(),
  pan: z.string().max(10).optional().nullable(),
  addressLine1: z.string().max(200).optional().nullable(),
  addressLine2: z.string().max(200).optional().nullable(),
  city: z.string().max(80).optional().nullable(),
  state: z.string().max(80).optional().nullable(),
  pincode: z.string().max(10).optional().nullable(),
  contactPerson: z.string().max(120).optional().nullable(),
  phone: z.string().max(20).optional().nullable(),
  email: z.string().email().optional().nullable(),
  isActive: z.boolean().optional(),
});

async function findCompanyClient(companyId: string, id: string) {
  const client = await db.client.findUnique({ where: { id } });
  if (!client || client.companyId !== companyId) return null;
  return client;
}

export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  await requirePermission(session, "invoices.view", "COMPANY");
  const { id } = await ctx.params;
  const existing = await findCompanyClient(session.companyId, id);
  if (!existing) return jsonError("Client not found", 404);

  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid client data"));
  const gstinError = gstinProblem(parsed.data.gstin !== undefined ? parsed.data.gstin : existing.gstin, parsed.data.state !== undefined ? parsed.data.state : existing.state);
  if (gstinError) return jsonError(gstinError);

  const data = { ...parsed.data };
  if (typeof data.gstin === "string") data.gstin = data.gstin.trim().toUpperCase() || null;
  const client = await db.client.update({ where: { id }, data });
  return Response.json({ client });
});

export const DELETE = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  await requirePermission(session, "invoices.view", "COMPANY");
  const { id } = await ctx.params;
  const existing = await findCompanyClient(session.companyId, id);
  if (!existing) return jsonError("Client not found", 404);

  const invoiceCount = await db.invoice.count({ where: { clientId: id } });
  if (invoiceCount > 0 || await db.workSite.count({where:{clientId:id}})) {
    // Keep ledger history intact — deactivate instead of delete.
    await db.client.update({ where: { id }, data: { isActive: false } });
    return Response.json({ ok: true, deactivated: true, message: `Client has ${invoiceCount} invoice(s); marked inactive instead of deleting` });
  }
  await db.client.delete({ where: { id } });
  return Response.json({ ok: true, deactivated: false });
});
