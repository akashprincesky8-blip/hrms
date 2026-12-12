import { handle, jsonError, requireAuth } from "@/lib/api";
import { gratuityPreview } from "@/lib/settlement-gratuity";

/** Read-only preview; uses the same verified wages and rules as preparation. */
export const GET = handle(async (req: Request) => {
  const { companyId } = await requireAuth(["ADMIN", "HR"]);
  const code = new URL(req.url).searchParams.get("code")?.trim();
  if (!code) return jsonError("Employee code missing");
  return Response.json(await gratuityPreview(companyId, code), {
    headers: { "Cache-Control": "private, no-store" },
  });
});
