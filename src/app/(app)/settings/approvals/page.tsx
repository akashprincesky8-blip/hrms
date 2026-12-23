import { redirect } from "next/navigation";
import { getFreshSession } from "@/lib/auth";
import DelegationPanel from "../../approvals/delegation-panel";
import PolicyBuilder from "./policy-builder";

/** Approval policy builder; administrators only (the APIs re-check the role). */
export default async function ApprovalSettingsPage() {
  const session = await getFreshSession();
  if (!session) redirect("/login?expired=1");
  if (session.role !== "ADMIN") redirect("/approvals");
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold text-slate-800">Approval policies</h1>
        <p className="text-sm text-slate-500">Who approves what, in which order, per module. Changes apply to new requests; requests already submitted keep their chain.</p>
      </div>
      <PolicyBuilder />
      <DelegationPanel adminView />
    </div>
  );
}
