import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";

type Ctx = { params: Promise<{ id: string }> };

async function findCompanyInvoice(companyId: string, id: string) {
  const invoice = await db.invoice.findUnique({
    where: { id },
    include: {
      client: true,
      lines: { orderBy: { id: "asc" } },
    },
  });
  if (!invoice || invoice.companyId !== companyId) return null;
  return invoice;
}

export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const { id } = await ctx.params;
  const invoice = await findCompanyInvoice(session.companyId, id);
  if (!invoice) return jsonError("Invoice not found", 404);
  return Response.json({ invoice });
});

const patchSchema = z.object({
  status: z.enum(["DRAFT", "ISSUED", "PARTIALLY_PAID", "PAID", "CANCELLED"]).optional(),
  amountPaid: z.number().nonnegative().optional(),
  notes: z.string().max(500).optional().nullable(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
});

/**
 * PATCH: update status / payments. Allowed transitions:
 * DRAFT → ISSUED, ISSUED → PARTIALLY_PAID/PAID/CANCELLED,
 * PARTIALLY_PAID → PAID. CANCELLED and PAID are terminal.
 */
const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  DRAFT: ["ISSUED", "CANCELLED"],
  ISSUED: ["PARTIALLY_PAID", "PAID", "CANCELLED", "ISSUED"],
  PARTIALLY_PAID: ["PARTIALLY_PAID", "PAID"],
  PAID: ["PAID"],
  CANCELLED: ["CANCELLED"],
};

export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const { id } = await ctx.params;
  const invoice = await findCompanyInvoice(session.companyId, id);
  if (!invoice) return jsonError("Invoice not found", 404);

  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid invoice update");

  const data: Record<string, unknown> = {};
  if (parsed.data.status && parsed.data.status !== invoice.status) {
    if (!ALLOWED_TRANSITIONS[invoice.status]?.includes(parsed.data.status)) {
      return jsonError(`Cannot change status from ${invoice.status} to ${parsed.data.status}`);
    }
    data.status = parsed.data.status;
  }
  if (parsed.data.amountPaid !== undefined) {
    const total = Number(invoice.total);
    const paid = parsed.data.amountPaid;
    if (paid > total) return jsonError("Amount paid cannot exceed the invoice total");
    data.amountPaid = paid;
    if (paid >= total && data.status === undefined && invoice.status !== "CANCELLED") {
      data.status = "PAID";
    } else if (paid > 0 && paid < total && data.status === undefined && ["ISSUED", "PARTIALLY_PAID"].includes(invoice.status)) {
      data.status = "PARTIALLY_PAID";
    }
  }
  if (parsed.data.notes !== undefined) data.notes = parsed.data.notes;
  if (parsed.data.dueDate !== undefined) {
    data.dueDate = parsed.data.dueDate ? new Date(`${parsed.data.dueDate}T00:00:00.000Z`) : null;
  }
  if (Object.keys(data).length === 0) return jsonError("Nothing to update");

  const updated = await db.invoice.update({ where: { id }, data });
  return Response.json({ invoice: updated });
});

export const DELETE = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const { id } = await ctx.params;
  const invoice = await findCompanyInvoice(session.companyId, id);
  if (!invoice) return jsonError("Invoice not found", 404);
  if (invoice.status !== "DRAFT") {
    return jsonError("Only draft invoices can be deleted; cancel issued ones instead");
  }
  await db.invoice.delete({ where: { id } });
  return Response.json({ ok: true });
});
