import {
  getContactSharesForPerson,
  getDb,
  getEngagementTimeline,
  jobCounterpartOrganizationId,
  listEndedEngagements,
  listEngagements,
  listPairSharingClocksForPerson,
} from "@matchwire/db";
import type { EndedEngagement, Engagement, EngagementTimeline } from "@matchwire/schema";

/**
 * Server-side engagement-ledger data access (ADR-0077): React Router
 * loaders call the `@matchwire/db` read model directly. Read-only — the
 * ledger's actions dispatch through the EXISTING verbs (`withdrawApplication`
 * in applications.server); this module adds no write path. `personId` always comes from the session, never the form,
 * and it is the WHOLE key: the ledger spans every employer the person has
 * engaged (ADR-0070).
 */

/** The person's in-progress ledger (home board + list surfaces). */
export async function loadEngagements(personId: string): Promise<Engagement[]> {
  return await listEngagements(getDb(), { personId });
}

/** The person's completed lane: terminal candidacies, newest first. */
export async function loadEndedEngagements(personId: string): Promise<EndedEngagement[]> {
  return await listEndedEngagements(getDb(), { personId });
}

/** One opened ledger page; `null` = one indistinguishable not-found. */
export async function loadEngagementTimeline(input: {
  personId: string;
  jobId: string;
}): Promise<EngagementTimeline | null> {
  return await getEngagementTimeline(getDb(), input);
}

/**
 * When the sharing with one company ends, read for a chat that has no job:
 * the pair's clock itself, the same reading the job's timeline carries. Null
 * while any selection of the pair is alive.
 */
export async function loadPairShareEndsAt(input: {
  personId: string;
  organizationId: string;
}): Promise<Date | null> {
  const clocks = await listPairSharingClocksForPerson(getDb(), input.personId, [
    input.organizationId,
  ]);
  const clock = clocks.get(input.organizationId);
  return clock?.allEnded === true ? clock.shareEndsAt : null;
}

/**
 * Whether the job's counterpart already holds a delivered contact channel of
 * the person — the ended screen's remaining contact details note renders
 * only for what actually passed. The counterpart is the JOB's owner; a vanished job reads false.
 */
export async function counterpartHoldsContacts(input: {
  personId: string;
  jobId: string;
}): Promise<boolean> {
  const db = getDb();
  const granteeOrganizationId = await jobCounterpartOrganizationId(db, input.jobId);
  if (granteeOrganizationId === null) return false;
  const shares = await getContactSharesForPerson(db, input.personId);
  return (shares ?? []).some((share) => share.organizationId === granteeOrganizationId);
}
