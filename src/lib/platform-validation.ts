import { z } from "zod";
export const platformPlanSchema = z.object({
  name: z.string().trim().min(2).max(80), monthlyPrice: z.number().min(0).max(9999999999),
  annualPrice: z.number().min(0).max(9999999999), description: z.string().trim().max(500).optional(),
  isActive: z.boolean().default(true),
});
