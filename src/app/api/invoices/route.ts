import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { InvoiceStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { ALLOWED_GST_RATES, clientStateCode, computeTotals, isValidGstin, stateCodeFromGstin } from "@/lib/billing";
import { getBillingConfig } from "@/lib/billing-server";
import { dateOnlySchema, paginationMeta, parsePagination } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";

const MAX_LINES = 100;
const INVOICE_STATUSES = ["DRAFT", "ISSUED", "PARTIALLY_PAID", "PAID", "CANCELLED"] as const satisfies readonly InvoiceStatus[];

/**
 * Reading client invoices needs invoices.view (default ADMIN, HR and MANAGER);
 * creating and editing them stays with ADMIN and HR, who also need the view
 * grant so a company that hides invoices from a role hides them completely.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  await requirePermission(session, "invoices.view", "COMPANY");
  const url = new URL(req.url);
  const status = url.searchParams.get("status");
  const clientId = url.searchParams.get("clientId");
  const fromValue = url.searchParams.get("from");
  const toValue = url.searchParams.get("to");
  const from = fromValue ? parseDateOnly(fromValue) : null;
  const to = toValue ? parseDateOnly(toValue) : null;
  if (fromValue && !from) return jsonError("from must be a valid YYYY-MM-DD date");
  if (toValue && !to) return jsonError("to must be a valid YYYY-MM-DD date");
  const page = parsePagination(url, { defaultPageSize: 200, maxPageSize: 500 });
  if (!page) return jsonError("page and pageSize must be positive integers (pageSize ≤ 500)");
  // Typed status filter: an unknown value narrows to undefined (list everything)
  // without casting an arbitrary string into the Prisma enum.
  const statusFilter = INVOICE_STATUSES.find((candidate) => candidate === status);

  const where = {
    companyId: session.companyId,
    ...(statusFilter ? { status: statusFilter } : {}),
    ...(clientId ? { clientId } : {}),
    ...(from || to ? { date: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
  };
  const [invoices, total] = await Promise.all([
    db.invoice.findMany({
      where,
      include: { client: { select: { code: true, name: true, gstin: true, state: true } } },
      orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      skip: page.skip, take: page.take,
    }),
    db.invoice.count({ where }),
  ]);
  const canManage = session.role === "ADMIN" || session.role === "HR";
  return Response.json({ invoices, ...paginationMeta(total, page.page, page.pageSize), access: { manage: canManage, tally: canManage, reconcile: session.role === "ADMIN" } });
});

const lineSchema = z.object({
  description: z.string({ error: "Describe each invoice line" }).min(1, "Describe each invoice line").max(200, "A line description can have at most 200 characters"),
  hsnCode: z.string().max(20, "HSN/SAC code can have at most 20 characters").optional().nullable(),
  qty: z.number({ error: "Enter the quantity of each line" }).positive("Quantity must be more than zero").max(100000, "Quantity can be at most 100000"),
  rate: z.number({ error: "Enter the rate of each line" }).nonnegative("Rate cannot be negative"),
  gstRate: z.number({ error: "Choose the GST rate of each line" }).refine((rate) => ALLOWED_GST_RATES.includes(rate), "Use a notified GST rate"),
});
const createSchema = z.object({
  clientId: z.string().min(1), date: dateOnlySchema, dueDate: dateOnlySchema.optional().nullable(),
  discount: z.number().nonnegative().optional(), notes: z.string().max(500).optional().nullable(),
  lines: z.array(lineSchema, { error: "Add at least one invoice line" }).min(1, "Add at least one invoice line").max(MAX_LINES, `An invoice can have at most ${MAX_LINES} lines`),
});

/** A line problem names the line ("Line 2: Enter the quantity of each line"); others read as issueMessage does. */
function invoiceProblem(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue && !issue.path.length) return "Send the invoice details: client, invoice date and at least one line";
  if (issue?.path[0] === "lines") {
    const index = issue.path[1];
    return typeof index === "number" ? `Line ${index + 1}: ${issue.message}` : issue.message;
  }
  return issueMessage(error, "Invalid invoice data");
}

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  await requirePermission(session, "invoices.view", "COMPANY");
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(invoiceProblem(parsed.error));
  const input = parsed.data;
  const client = await db.client.findFirst({ where: { id: input.clientId, companyId: session.companyId } });
  if (!client) return jsonError("Client not found", 404);
  if (client.gstin && !isValidGstin(client.gstin)) return jsonError("Client GSTIN is invalid");

  const billing = await getBillingConfig(session.companyId);
  const totals = computeTotals(input.lines.map((line) => ({
    description: line.description, qty: line.qty, rate: line.rate, gstRate: line.gstRate,
  })), {
    discount: input.discount,
    companyStateCode: billing.companyStateCode ?? stateCodeFromGstin(billing.companyGstin),
    clientStateCode: clientStateCode(client),
  });
  const date = parseDateOnly(input.date)!;
  const dueDate = input.dueDate ? parseDateOnly(input.dueDate) : null;
  if (dueDate && dueDate < date) return jsonError("Due date cannot be before the invoice date");
  const gross = input.lines.reduce((sum, line) => sum + line.qty * line.rate, 0);
  if ((input.discount ?? 0) > gross) return jsonError("Discount cannot be more than the subtotal");

  let invoice: Awaited<ReturnType<typeof db.invoice.create>> | null = null;
  for (let attempt = 0; attempt < 4 && !invoice; attempt++) {
    try {
      invoice = await db.$transaction(async (tx) => {
        // Drafts get a placeholder; the GST series number is taken when the
        // invoice is issued, so deleted drafts never leave gaps or reuse numbers.
        const number = `DRAFT-${randomBytes(4).toString("hex").toUpperCase()}`;
        const invoice = await tx.invoice.create({
          data: {
            companyId: session.companyId, clientId: client.id, number, date, dueDate,
            subtotal: totals.subtotal, discount: totals.discount, cgst: totals.cgst, sgst: totals.sgst,
            igst: totals.igst, roundOff: totals.roundOff, total: totals.total,
            notes: input.notes ?? null, termsText: billing.termsText ?? null, createdById: session.sub,
            lines: { create: input.lines.map((line, index) => ({
              description: line.description, hsnCode: line.hsnCode ?? null, qty: line.qty,
              rate: line.rate, gstRate: line.gstRate, amount: totals.lineAmounts[index],
            })) },
          },
          include: { client: { select: { code: true, name: true } }, lines: true },
        });
        await writeAudit({ companyId: session.companyId, userId: session.sub, action: "INVOICE_CREATED", entity: "Invoice", entityId: invoice.id, meta: { number: invoice.number } }, tx);
        return invoice;
      }, { isolationLevel: "Serializable" });
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined;
      if (code && ["P2002", "P2034"].includes(code) && attempt < 3) continue;
      throw error;
    }
  }
  if (!invoice) return jsonError("Could not reserve an invoice number; retry the request", 409);
  return Response.json({ invoice, totals: { isInterState: totals.isInterState, taxable: totals.taxable } }, { status: 201 });
});

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
