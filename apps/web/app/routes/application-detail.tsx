import { data, redirect } from "react-router";
import { loadApplicationDetail } from "../applications.server";
import { getInstance } from "../i18n/i18next.server";
import { CANDIDATE_DECISIONS_HREF } from "../lib/candidate-home";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/application-detail";

/**
 * A job seat's room is the engagement; an agreement seat's is its chat (ADR-0229). A seat with neither
 * falls back to the candidate queue.
 */
export function applicationSeatHref(detail: {
  jobId: string | null;
  threadId: string | null;
}): string {
  if (detail.jobId !== null) return `/engagements/${detail.jobId}`;
  if (detail.threadId !== null) return `/conversations/${detail.threadId}`;
  return CANDIDATE_DECISIONS_HREF;
}

/**
 * Resolves the candidate's legacy application ID and redirects to the canonical
 * engagement ledger. Malformed, inaccessible, cross-organization, and absent IDs share
 * one 404. Slot responses and withdrawal remain owned by decisions and engagement
 * actions rather than a duplicate detail surface.
 */
export async function loader({ request, params, context }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);
  const detail = await loadApplicationDetail({
    personId: session.personId,
    candidacyId: params.candidacyId,
  });
  if (detail === null) {
    throw data(t("applications:detail.notFound"), { status: 404 });
  }
  throw redirect(applicationSeatHref(detail), 302);
}

/** The loader always redirects or 404s — nothing renders. */
export default function ApplicationDetailRedirect() {
  return null;
}
