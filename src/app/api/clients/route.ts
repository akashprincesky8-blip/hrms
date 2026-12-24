import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { gstinProblem } from "@/lib/billing";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";

/** GET: list billing clients (Tally ledger masters) for the company. */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  await requirePermission(session, "invoices.view", "COMPANY");
  const url = new URL(req.url);
  const type = url.searchParams.get("type");
  const search = url.searchParams.get("q")?.trim();

  const clients = await db.client.findMany({
    where: {
      companyId: session.companyId,
      ...(type === "CUSTOMER" || type === "VENDOR" ? { type } : {}),
      ...(search ? { OR: [{ name: { contains: search, mode: "insensitive" } }, { code: { contains: search, mode: "insensitive" } }] } : {}),
    },
    orderBy: { code: "asc" },
    take: 500,
  });
  return Response.json({ clients });
});

const clientSchema = z.object({
  code: z.string().min(1).max(60).regex(/^[A-Za-z0-9._-]+$/, "Use letters, numbers, dot, dash or underscore"),
  name: z.string().min(1).max(120),
  type: z.enum(["CUSTOMER", "VENDOR"]).default("CUSTOMER"),
  gstin: z.string().max(15).optional().nullable(),
  pan: z.string().max(10).optional().nullable(),
  addressLine1: z.string().max(200).optional().nullable(),
  addressLine2: z.string().max(200).optional().nullable(),
  city: z.string().max(80).optional().nullable(),
  state: z.string().max(80).optional().nullable(),
  pincode: z.string().max(10).optional().nullable(),
  country: z.string().max(80).optional(),
  contactPerson: z.string().max(120).optional().nullable(),
  phone: z.string().max(20).optional().nullable(),
  email: z.string().email().optional().nullable(),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  await requirePermission(session, "invoices.view", "COMPANY");
  const parsed = clientSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid client data"));
  const data = parsed.data;
  const gstinError = gstinProblem(data.gstin, data.state);
  if (gstinError) return jsonError(gstinError);

  const exists = await db.client.findUnique({
    where: { companyId_code: { companyId: session.companyId, code: data.code } },
  });
  if (exists) return jsonError(`A client with code "${data.code}" already exists`);

  const client = await db.$transaction(async (tx) => {
    const client = await tx.client.create({
    data: { ...data, companyId: session.companyId, gstin: data.gstin?.trim().toUpperCase() || null },
  });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "CLIENT_CREATED", entity: "Client", entityId: client.id, meta: { code: client.code } }, tx);
    return client;
  });
  return Response.json({ client }, { status: 201 });
});
