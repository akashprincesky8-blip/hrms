import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { writeAudit } from "@/lib/audit";

type Ctx = { params: Promise<{ id: string }> };
async function findCompanyInvoice(companyId: string, id: string) {
  return db.invoice.findFirst({
    where: { id, companyId },
    include: { client: true, lines: { orderBy: { id: "asc" } } },
  });
}

export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const invoice = await findCompanyInvoice(session.companyId, (await ctx.params).id);
  return invoice ? Response.json({ invoice }) : jsonError("Invoice not found", 404);
});

const patchSchema = z.object({
  status: z.enum(["DRAFT", "ISSUED", "PARTIALLY_PAID", "PAID", "CANCELLED"]).optional(),
  amountPaid: z.number().nonnegative().optional(), notes: z.string().max(500).optional().nullable(),
  dueDate: dateOnlySchema.optional().nullable(),
});
const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  DRAFT: ["ISSUED", "CANCELLED"],
  ISSUED: ["ISSUED", "PARTIALLY_PAID", "PAID", "CANCELLED"],
  PARTIALLY_PAID: ["PARTIALLY_PAID", "PAID"], PAID: ["PAID"], CANCELLED: ["CANCELLED"],
};

export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const { id } = await ctx.params;
  const invoice = await findCompanyInvoice(session.companyId, id);
  if (!invoice) return jsonError("Invoice not found", 404);
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(parsed.error.issues[0]?.message || "Invalid invoice update");
  const input = parsed.data;
  const data: Record<string, unknown> = {};

  const total = Number(invoice.total);
  const currentPaid = Number(invoice.amountPaid);
  const nextPaid = input.amountPaid ?? currentPaid;
  if (input.amountPaid !== undefined) {
    if (["DRAFT", "CANCELLED"].includes(invoice.status)) return jsonError("Payments can only be recorded against an issued invoice");
    if (nextPaid < currentPaid) return jsonError("Amount paid cannot be reduced; record a credit note or refund instead");
    if (nextPaid > total) return jsonError("Amount paid cannot exceed the invoice total");
    data.amountPaid = nextPaid;
  }

  let desiredStatus = input.status;
  const paymentStatus = nextPaid >= total ? "PAID" : nextPaid > 0 ? "PARTIALLY_PAID" : undefined;
  if (input.amountPaid !== undefined) {
    if (desiredStatus && paymentStatus && desiredStatus !== paymentStatus) return jsonError(`Amount paid requires status ${paymentStatus}`);
    desiredStatus = paymentStatus ?? desiredStatus;
  }
  if (desiredStatus === "PAID" && nextPaid < total) return jsonError("A paid invoice must have its full amount recorded");
  if (desiredStatus === "PARTIALLY_PAID" && !(nextPaid > 0 && nextPaid < total)) return jsonError("A partially paid invoice needs an amount between zero and the total");
  if (desiredStatus && desiredStatus !== invoice.status) {
    if (!ALLOWED_TRANSITIONS[invoice.status]?.includes(desiredStatus)) {
      return jsonError(`Cannot change status from ${invoice.status} to ${desiredStatus}`);
    }
    data.status = desiredStatus;
  }

  if (input.notes !== undefined) data.notes = input.notes;
  if (input.dueDate !== undefined) {
    const dueDate = input.dueDate ? parseDateOnly(input.dueDate) : null;
    if (dueDate && dueDate < invoice.date) return jsonError("Due date cannot be before the invoice date");
    data.dueDate = dueDate;
  }
  if (!Object.keys(data).length) return jsonError("Nothing to update");
  const updated = await db.invoice.update({ where: { id }, data });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "INVOICE_UPDATED", entity: "Invoice", entityId: id, meta: { fields: Object.keys(data), status: updated.status } });
  return Response.json({ invoice: updated });
});

export const DELETE = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const { id } = await ctx.params;
  const invoice = await findCompanyInvoice(session.companyId, id);
  if (!invoice) return jsonError("Invoice not found", 404);
  if (invoice.status !== "DRAFT") return jsonError("Only draft invoices can be deleted; cancel issued ones instead");
  await db.invoice.delete({ where: { id } });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "INVOICE_DELETED", entity: "Invoice", entityId: id, meta: { number: invoice.number } });
  return Response.json({ ok: true });
});
