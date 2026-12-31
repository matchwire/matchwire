import { redirect } from "react-router";
import { requireStaffSession } from "../staff-session.server";
import type { Route } from "./+types/job-interest";

/**
 * Preserves the retired interest-panel deep link as a permanent redirect into
 * the job room, whose mutual band now surfaces the pairs this panel showed.
 * GET and POST alike, no copy anywhere (D4). This route checks only the staff
 * realm (the historical posture); the destination owns full authorization and
 * indistinguishable not-found handling.
 */
export async function loader({ request, params }: Route.LoaderArgs) {
  await requireStaffSession(request);
  return redirect(`/jobs/${params.jobId}`, { status: 301 });
}

export async function action({ request, params }: Route.ActionArgs) {
  await requireStaffSession(request);
  return redirect(`/jobs/${params.jobId}`, { status: 301 });
}

export default function JobInterestRedirect() {
  return null;
}
