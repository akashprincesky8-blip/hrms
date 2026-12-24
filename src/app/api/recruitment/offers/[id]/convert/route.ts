import { randomBytes } from "node:crypto";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { assertManage } from "@/lib/recruitment";
import { convertOffer } from "@/lib/handlers/offer";
import { bankAccountSchema, ifscSchema, panSchema, skillCategorySchema, uanSchema } from "@/app/api/employees/_lib";
import { dateOnly, optionalId, recruitmentSession } from "../../../_lib";

type Ctx = { params: Promise<{ id: string }> };

const schema = z.object({
  // Terminal and PIN lookups are upper-case, as in POST /api/employees.
  employeeCode: z.string().trim().min(1, "Enter the employee code").max(30).transform((code) => code.toUpperCase()),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  email: z.string().trim().email("Enter a valid email").max(200),
  phone: z.string().trim().max(30).nullable().optional(),
  dateOfJoining: dateOnly.nullable().optional(),
  managerId: optionalId,
  defaultShiftId: optionalId,
  noticePeriodDays: z.number().int().min(0).max(365).nullable().optional(),
  probationEndsOn: dateOnly.nullable().optional(),
  // Same rules as POST /api/employees; all optional.
  skillCategory: skillCategorySchema.nullable().optional(),
  panNumber: panSchema.optional(), uanNumber: uanSchema.optional(),
  pfNumber: z.string().trim().max(30).optional(), esiNumber: z.string().trim().max(30).optional(),
  bankName: z.string().trim().max(100).optional(), bankAccount: bankAccountSchema.optional(), bankIfsc: ifscSchema.optional(),
  pfApplicable: z.boolean().optional(), epsEligible: z.boolean().optional(),
  higherPensionOpted: z.boolean().optional(), ptExempt: z.boolean().optional(),
  createLogin: z.boolean().default(true),
});

/**
 * Convert an ACCEPTED offer into an employee (recruitment.manage and
 * employees.edit; employees.login.manage when a login is created). Returns the
 * temporary password once, like POST /api/employees.
 */
export const POST = handle<Ctx>(async (req, ctx) => {
  const { session, viewer } = await recruitmentSession();
  assertManage(viewer);
  await requirePermission(session, "employees.edit", "PLANT");
  const { id } = await ctx.params;
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the new employee's details"));
  const input = parsed.data;
  if (input.createLogin) await requirePermission(session, "employees.login.manage", "PLANT");

  const temporaryPassword = input.createLogin ? `Np!${randomBytes(9).toString("base64url")}` : undefined;
  const passwordHash = temporaryPassword ? await bcrypt.hash(temporaryPassword, 12) : null;
  const { employee, offer } = await db.$transaction((tx) => convertOffer(tx, viewer, id, {
    ...input, phone: input.phone ?? null, dateOfJoining: input.dateOfJoining ?? null, noticePeriodDays: input.noticePeriodDays ?? null, probationEndsOn: input.probationEndsOn ?? null,
    skillCategory: input.skillCategory ?? null,
  }, passwordHash));
  return Response.json({
    employee: { id: employee.id, employeeCode: employee.employeeCode, firstName: employee.firstName, lastName: employee.lastName, dateOfJoining: employee.dateOfJoining },
    offer: { id: offer.id, status: offer.status },
    temporaryPassword,
  }, { status: 201 });
});
