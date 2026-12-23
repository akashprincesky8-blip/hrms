import { redirect } from "next/navigation";
import { getFreshSession } from "@/lib/auth";
import { permissionScope } from "@/lib/permissions";
import SchedulerPanel from "./scheduler-panel";

/** Scheduled jobs for this company (scheduler.manage; the APIs re-check it). */
export default async function SchedulerSettingsPage() {
  const session = await getFreshSession();
  if (!session) redirect("/login?expired=1");
  if ((await permissionScope(session, "scheduler.manage")) === "NONE") redirect("/settings");
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold text-slate-800">Scheduled jobs</h1>
        <p className="text-sm text-slate-500">
          Background jobs run when your server&apos;s scheduler calls the cron endpoint. Each run is recorded here with counts only.
          &quot;Run now&quot; runs a job for this company immediately; jobs are safe to repeat.
        </p>
      </div>
      <SchedulerPanel />
    </div>
  );
}
