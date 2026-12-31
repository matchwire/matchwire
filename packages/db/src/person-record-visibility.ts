import { eq, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

/**
 * The organization axis of PERSON-ANCHORED rows — candidacies, threads,
 * interview slots, material requests, interests. The
 * counterpart of `job-visibility.ts`'s {@link jobOrganizationCondition} for
 * the rows that hang off a person rather than off a posting, and it exists
 * for the same reason: which organization's rows a read serves is a property
 * of WHO IS ASKING, never an ambient value the caller happens to hold.
 *
 * - **staff**: the viewer's own organization, and only it. Every employer
 *   surface keeps exactly the narrowing it had — a staff face never sees a
 *   row belonging to another employer. This arm names no staff member: the
 *   entrance that uses it reads the record, or the job it names, as the
 *   acting one before it answers or writes (ADR-0149).
 * - **candidate**: NO organization narrowing. A candidate belongs to no
 *   organization (ADR-0070: `organizations` is the employer entity and the
 *   marketplace is one shared pool), so the person's own key — `person_id` /
 *   `person_token` — is the whole predicate. The decisions they owe, the
 *   scouts they received, and the materials they were asked for are theirs
 *   across every employer they have ever engaged.
 *
 * Deliberately a discriminated audience, never an optional `organizationId`:
 * a candidate read that "forgot" to narrow and a candidate read that
 * STRUCTURALLY CANNOT narrow must not look the same in a diff. Composing
 * this seam is what makes the absence of a predicate readable as a viewer
 * branch instead of an omission a later implementer helpfully "restores".
 *
 * A read whose caller is one-sided does NOT take a viewer — it drops the
 * axis from its signature entirely (`candidate-decisions.ts`,
 * `engagements.ts`, `conversation-inbox.ts`, `candidacies.ts`'s keyed
 * detail). A WRITE's organization is neither a
 * viewer nor a context: it is a fact carried by the target row (the job's
 * employer), resolved the way `jobCounterpartOrganizationId` resolves it.
 *
 * This module deliberately references NO table — it takes the column to
 * constrain — so it stays out of the ADR-0149 `jobs`-reader ledger and
 * composes into any query that spreads it into an `and(...)`.
 */

/** Who a person-anchored read serves — the required axis of every shared read. */
export type PersonRecordViewer = { side: "staff"; organizationId: string } | { side: "candidate" };

/**
 * The one candidate-side viewer value. Grep-auditable: a call site passing
 * this constant asserts its read serves the person themselves across every
 * employer — review any new usage against that claim.
 */
export const CANDIDATE_VIEWER = { side: "candidate" } as const satisfies PersonRecordViewer;

/** The staff arm's constructor, so a call site never hand-rolls the discriminant. */
export function staffRecordViewer(context: { organizationId: string }): PersonRecordViewer {
  return { side: "staff", organizationId: context.organizationId };
}

/**
 * The drizzle composition helper: the organization condition for this viewer,
 * or `undefined` when the viewer carries no organization axis. Callers spread
 * it into `and(...)` beside their person predicate.
 */
export function personRecordOrganizationCondition(
  viewer: PersonRecordViewer,
  column: AnyPgColumn,
): SQL | undefined {
  // Named by the one side that has no organization: an arm added later narrows unless it says otherwise.
  return viewer.side === "candidate" ? undefined : eq(column, viewer.organizationId);
}
