import { redirect } from "react-router";
import type { Route } from "./+types/candidate-request-evaluation";

/**
 * Preserves the retired single-request compose as a permanent redirect into
 * the candidate detail page, where staff request evaluations from the sidebar. The query is
 * dropped — the old face carried none that mattered.
 * Authentication belongs to the destination; the redirect says nothing.
 */
export function loader({ params }: Route.LoaderArgs) {
  return redirect(`/candidates/${params.personId}`, { status: 301 });
}

export function action({ params }: Route.ActionArgs) {
  return redirect(`/candidates/${params.personId}`, { status: 301 });
}

export default function CandidateRequestEvaluationRedirect() {
  return null;
}
