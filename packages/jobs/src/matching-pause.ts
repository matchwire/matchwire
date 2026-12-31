import { acceptsNewRelationship, acceptsNewRelationshipForJobs } from "@matchwire/edition";

/**
 * The matching-pause read shared by the worker lanes: the one question of the
 * organization relationship gate, asked for the act of starting a relationship
 * (ADR-0133). Community accepts before any read; a registered module answers,
 * and why it refuses stays on its side.
 */
export async function isNewMatchingPaused(organizationId: string): Promise<boolean> {
  return !(await acceptsNewRelationship({ organizationId, action: "start" })).accepts;
}

/**
 * The same question for a list of jobs, for the act of starting: the ids
 * among `jobIds` the organization does NOT accept a new relationship on now
 * — the candidate agent's exclusion set, injected into the scan and fan
 * cores. Community answers the empty set before any read; a registered
 * module answers per id, and an organization it refuses refuses every id.
 */
export async function jobsNotAccepting(
  organizationId: string,
  jobIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const answers = await acceptsNewRelationshipForJobs({ organizationId, action: "start", jobIds });
  const refused = new Set<string>();
  for (const [jobId, answer] of answers) {
    if (!answer.accepts) refused.add(jobId);
  }
  return refused;
}
