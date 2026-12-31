import { displayRequisitionState } from "@matchwire/schema";
import { guardRead } from "../lib/transport-failure";
import { loadJobSwitcherRows } from "../job-board.server";
import { requireFullStaff } from "../org.server";
import type { Route } from "./+types/api-job-switcher";

/**
 * The job switcher's resource read: every job of the caller's organization in
 * the ledger's order, as five facts per row — identity, title, publication,
 * seat state, and the shared decision marker. Gated by `jobs:view` (the job's
 * own reading permission); the switcher overlay loads it through one fetcher
 * read each time it opens, so the shell loader carries nothing. This is an
 * intra-organization operational read: no impression, no disclosure event —
 * selecting a row is the same deliberate navigation as a ledger row link.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireFullStaff(request, context);
  const rows = await loadJobSwitcherRows(
    { organizationId: session.organizationId },
    session.personId,
  );
  return {
    rows: rows.map((row) => ({
      jobId: row.jobId,
      title: row.title,
      published: row.published,
      // Project the shared display state so the switcher wears the ledger's
      // exact publication word (an unpublished converted job reads as filled).
      // Presentation-only; it never drives lifecycle decisions.
      requisitionState: displayRequisitionState({
        requisitionState: row.requisitionState,
        published: row.published,
        hasConvertedHire: row.hasConvertedHire,
      }),
      hasPendingDecisions: row.hasPendingDecisions,
    })),
  };
}

/** A read cut off before the server's answer stays in the open switcher (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

export async function action() {
  return new Response(null, { status: 405, headers: { Allow: "GET" } });
}
