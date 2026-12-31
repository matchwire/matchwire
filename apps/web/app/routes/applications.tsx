import { redirect } from "react-router";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";

/**
 * Preserves the legacy application-list deep link as a permanent redirect to the
 * candidate home (`CANDIDATE_HOME_HREF`, the bare `/` — ADR-0240).
 * Active and completed applications now live on the engagement board. Candidate
 * authentication runs before this contentless route; legacy detail links remain a
 * separate redirect through `application-detail.tsx`.
 */
export function loader() {
  return redirect(CANDIDATE_HOME_HREF, { status: 301 });
}

export function action() {
  return redirect(CANDIDATE_HOME_HREF, { status: 301 });
}

export default function ApplicationsRedirect() {
  return null;
}
