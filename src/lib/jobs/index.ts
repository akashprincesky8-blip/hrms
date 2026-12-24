/**
 * Every scheduled job registers itself when its module is imported; import
 * this file (not the individual modules) before calling runJob / runAll /
 * listJobs. Order here is the order runAll uses.
 */
import "./task-reminders";
import "./device-health";
import "./expiry-alerts";
import "./approval-sla";
import "./scheduled-reports";
import "./leave-year-end";
import "./comp-off-expiry";
import "./shift-swap-expiry";
import "./forgotten-checkout";
import "./lock-keys";

export { getJob, listJobs, runAll, runJob } from "../scheduler";
export type { JobContext, JobDefinition, JobResult, JobRunSummary, CompanyRun } from "../scheduler";
