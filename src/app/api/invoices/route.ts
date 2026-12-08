import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { computeTotals, nextInvoiceNumber, GST_RATES, isValidGstin } from "@/lib/billing";
import { getBillingConfig } from "@/lib/billing-server";
import { stateCodeFromGstin } from "@/lib/billing";

const MAX_LINES = 100;

/** GET: list invoices with optional filters. */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const url = new URL(req.url);
  const status = url.searchParams.get("status");
  const clientId = url.searchParams.get("clientId");
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");

  const dateFilter = (v: string | null, bound: "gte" | "lte") => {
    if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return {};
    const d = new Date(`${v}T00:00:00.000Z`);
    if (Number.isNaN(d.getTime())) return {};
    return { [bound]: d };
  };
  if (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) return jsonError("from must be YYYY-MM-DD");
  if (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) return jsonError("to must be YYYY-MM-DD");

  const invoices = await db.invoice.findMany({
    where: {
      companyId: session.companyId,
      ...(status && ["DRAFT", "ISSUED", "PARTIALLY_PAID", "PAID", "CANCELLED"].includes(status) ? { status: status as never } : {}),
      ...(clientId ? { clientId } : {}),
      ...(from || to ? { date: { ...dateFilter(from, "gte"), ...dateFilter(to, "lte") } } : {}),
    },
    include: { client: { select: { code: true, name: true, gstin: true, state: true } } },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    take: 200,
  });
  return Response.json({ invoices });
});

const lineSchema = z.object({
  description: z.string().min(1).max(200),
  hsnCode: z.string().max(20).optional().nullable(),
  qty: z.number().positive().max(100000),
  rate: z.number().nonnegative(),
  gstRate: z.union([z.literal(0), z.literal(5), z.literal(12), z.literal(18), z.literal(28)]),
});

const createSchema = z.object({
  clientId: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  discount: z.number().nonnegative().optional(),
  notes: z.string().max(500).optional().nullable(),
  lines: z.array(lineSchema).min(1).max(MAX_LINES),
});

/**
 * POST: create an invoice. Totals (GST split, round-off) are always computed
 * server-side; the client-supplied numbers are ignored. The invoice starts
 * as DRAFT — issue/mark-paid/cancel happen via PATCH.
 */
export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(parsed.error.issues[0]?.message || "Invalid invoice data");
  const input = parsed.data;

  const client = await db.client.findUnique({ where: { id: input.clientId } });
  if (!client || client.companyId !== session.companyId) return jsonError("Client not found", 404);
  if (client.gstin && !isValidGstin(client.gstin)) return jsonError("Client GSTIN is invalid");

  const billing = await getBillingConfig(session.companyId);
  const totals = computeTotals(
    input.lines.map((l) => ({ description: l.description, qty: l.qty, rate: l.rate, gstRate: l.gstRate })),
    {
      discount: input.discount,
      companyStateCode: billing.companyStateCode ?? stateCodeFromGstin(billing.companyGstin),
      clientStateCode: stateCodeFromGstin(client.gstin),
    },
  );

  const date = new Date(`${input.date}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return jsonError("Invalid invoice date");

  // Reserve the next number atomically enough for a demo-scale app: check
  // existing numbers, then rely on the (companyId, number) unique index.
  const existing = await db.invoice.findMany({
    where: { companyId: session.companyId },
    select: { number: true },
  });
  const number = nextInvoiceNumber(date, billing.invoicePrefix, existing.map((i) => i.number));

  const invoice = await db.invoice.create({
    data: {
      companyId: session.companyId,
      clientId: client.id,
      number,
      date,
      dueDate: input.dueDate ? new Date(`${input.dueDate}T00:00:00.000Z`) : null,
      subtotal: totals.subtotal,
      discount: totals.discount,
      cgst: totals.cgst,
      sgst: totals.sgst,
      igst: totals.igst,
      roundOff: totals.roundOff,
      total: totals.total,
      notes: input.notes ?? null,
      termsText: billing.termsText ?? null,
      createdById: session.sub,
      lines: {
        create: input.lines.map((l, i) => ({
          description: l.description,
          hsnCode: l.hsnCode ?? null,
          qty: l.qty,
          rate: l.rate,
          gstRate: l.gstRate,
          amount: totals.lineAmounts[i],
        })),
      },
    },
    include: { client: { select: { code: true, name: true } }, lines: true },
  });

  return Response.json({ invoice, totals: { isInterState: totals.isInterState, taxable: totals.taxable } }, { status: 201 });
});

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
