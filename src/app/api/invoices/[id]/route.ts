import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { nextInvoiceNumber } from "@/lib/billing";
import { getBillingConfig } from "@/lib/billing-server";
import { requirePermission } from "@/lib/permissions";
import { withTxRetry } from "@/lib/tx-retry";

type Ctx = { params: Promise<{ id: string }> };
async function findCompanyInvoice(companyId: string, id: string) {
  return db.invoice.findFirst({
    where: { id, companyId },
    include: { client: true, lines: { orderBy: { id: "asc" } } },
  });
}

export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  await requirePermission(session, "invoices.view", "COMPANY");
  const invoice = await findCompanyInvoice(session.companyId, (await ctx.params).id);
  return invoice ? Response.json({ invoice }) : jsonError("Invoice not found", 404);
});

const patchSchema = z.object({
  status: z.enum(["DRAFT", "ISSUED", "PARTIALLY_PAID", "PAID", "CANCELLED"]).optional(),
  amountPaid: z.number().nonnegative().optional(), notes: z.string().max(500).optional().nullable(),
  dueDate: dateOnlySchema.optional().nullable(),
  /** Why an issued invoice is cancelled (kept in the audit trail for the GST credit note). */
  cancelReason: z.string().trim().max(300).optional(),
});
const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  DRAFT: ["ISSUED", "CANCELLED"],
  ISSUED: ["ISSUED", "PARTIALLY_PAID", "PAID", "CANCELLED"],
  PARTIALLY_PAID: ["PARTIALLY_PAID", "PAID"], PAID: ["PAID"], CANCELLED: ["CANCELLED"],
};

export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  await requirePermission(session, "invoices.view", "COMPANY");
  const { id } = await ctx.params;
  const invoice = await findCompanyInvoice(session.companyId, id);
  if (!invoice) return jsonError("Invoice not found", 404);
  if (invoice.tallySyncClaimId) return jsonError("Reconcile the pending Tally sync before editing this invoice", 409);
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid invoice update"));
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
  if (desiredStatus === "CANCELLED" && invoice.status !== "CANCELLED" && invoice.status !== "DRAFT" && (input.cancelReason ?? "").length < 3) {
    return jsonError("Give a reason for cancelling an issued invoice");
  }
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

  // Re-read and apply inside a Serializable transaction guarded by the
  // status we validated against, so concurrent payment edits cannot both
  // pass the amountPaid/total checks on stale reads.
  const prefix = data.status === "ISSUED" && invoice.number.startsWith("DRAFT-") ? (await getBillingConfig(session.companyId)).invoicePrefix : null;
  const updated = await withTxRetry(() => db.$transaction(async (tx) => {
    const fresh = await tx.invoice.findFirst({ where: { id, companyId: session.companyId } });
    if (!fresh || fresh.tallySyncClaimId || fresh.status !== invoice.status || Number(fresh.amountPaid) !== currentPaid) {
      throw new Error("INVOICE_CONFLICT");
    }
    // Issuing takes the next number in the GST series (Serializable: no two issues share one).
    if (prefix !== null) {
      const existing = await tx.invoice.findMany({ where: { companyId: session.companyId }, select: { number: true } });
      data.number = nextInvoiceNumber(fresh.date, prefix, existing.map((item) => item.number));
    }
    const updated = await tx.invoice.update({ where: { id }, data });
    await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "INVOICE_UPDATED", entity: "Invoice", entityId: id, metaJson: { fields: Object.keys(data), status: updated.status, ...(data.status === "CANCELLED" && input.cancelReason ? { cancelReason: input.cancelReason } : {}) } } });
    return updated;
  }, { isolationLevel: "Serializable" })).catch((error: unknown) => {
    if (error instanceof Error && error.message === "INVOICE_CONFLICT") {
      throw new ApiError(409, "This invoice changed while you were editing; reload and try again");
    }
    throw error;
  });
  return Response.json({ invoice: updated });
});

export const DELETE = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  await requirePermission(session, "invoices.view", "COMPANY");
  const { id } = await ctx.params;
  const invoice = await findCompanyInvoice(session.companyId, id);
  if (!invoice) return jsonError("Invoice not found", 404);
  if (invoice.status !== "DRAFT") return jsonError("Only draft invoices can be deleted; cancel issued ones instead");
  await db.$transaction(async (tx) => {
    const deleted = await tx.invoice.deleteMany({ where: { id, companyId: session.companyId, status: "DRAFT" } });
    if (deleted.count !== 1) throw new ApiError(409, "Invoice changed; reload and try again");
    await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "INVOICE_DELETED", entity: "Invoice", entityId: id, metaJson: { number: invoice.number } } });
  });
  return Response.json({ ok: true });
});
