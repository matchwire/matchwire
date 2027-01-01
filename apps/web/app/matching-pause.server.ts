import {
  acceptsNewRelationship,
  hasExtension,
  organizationRelationshipGateSlot,
  type RelationshipRefusal,
} from "@matchwire/edition";

/**
 * Whether NEW matching is paused for the organization: the one question of
 * the organization relationship gate, asked for the act of starting a
 * relationship (ADR-0133). Community accepts before any read; a registered
 * module answers, and why it refuses stays on its side — this tier reads
 * the verdict alone.
 *
 * `db` is the transaction of a writer that asks from inside one (the
 * interest verb): it rides the question, so a module that reads to answer
 * reads through it rather than on a second connection (ADR-0265). The same
 * holds for every helper below that takes one; a caller outside any
 * transaction passes none.
 */
export async function isNewMatchingPaused(organizationId: string, db?: unknown): Promise<boolean> {
  return !(await acceptsNewRelationship({ organizationId, action: "start", ...handle(db) }))
    .accepts;
}

/** Keep the module's reasons out of discovery. Only the owner and job IDs matter. */
export async function discoveryExclusion(
  organizationId: string,
  db?: unknown,
  jobId?: string,
): Promise<boolean | ReadonlySet<string>> {
  const answer = await acceptsNewRelationship({
    organizationId,
    action: "start",
    includeJobRefusals: true,
    ...(jobId !== undefined && { jobId, heldPlaces: 0 }),
    ...handle(db),
  });
  if (!answer.accepts) return true;
  return answer.jobRefusals?.size ? new Set(answer.jobRefusals.keys()) : false;
}

/** The question's `db` member — present only when the caller holds a transaction. */
function handle(db: unknown): { db?: unknown } {
  return db === undefined ? {} : { db };
}

/**
 * One request's memo of {@link discoveryExclusion}: the candidate's
 * discovery reads (the rail's count and the page, or the search) ask about
 * the same organizations, and a request asks the seam once per organization
 * (ADR-0133). The memo lives for the request that made it and never longer.
 * An organization is asked with the transaction of the read that asked
 * first; a later read is answered from the memo and reads nothing.
 */
export function newMatchingPauseMemo() {
  const answers = new Map<string, ReturnType<typeof discoveryExclusion>>();
  return (organizationId: string, db?: unknown) => {
    let answer = answers.get(organizationId);
    if (answer === undefined) {
      answer = discoveryExclusion(organizationId, db);
      answers.set(organizationId, answer);
    }
    return answer;
  };
}

/**
 * The option that leaves the jobs of paused organizations out of a count that
 * speaks for matching (ADR-0241). Without a registered gate it is empty, so
 * community sends the count's plain statement. It keeps no answers: one count
 * asks about each organization once, and the next count asks again.
 */
export function matchingPauseExclusion(): { isOrganizationExcluded?: typeof discoveryExclusion } {
  return hasExtension(organizationRelationshipGateSlot)
    ? { isOrganizationExcluded: discoveryExclusion }
    : {};
}

/**
 * Ask once per proposal. The answer can include job refusals for a
 * candidate who chose first, even when the organization also refuses.
 */
export async function proposalRefusalForOrganization(
  organizationId: string,
  db?: unknown,
  hasChosenJobs = false,
) {
  const answer = await acceptsNewRelationship({
    organizationId,
    action: "propose",
    ...handle(db),
    ...(hasChosenJobs && { includeJobRefusals: true }),
  });
  const refusal = answer.accepts ? null : answer.refusal;
  return hasChosenJobs && answer.jobRefusals !== undefined
    ? { refusal, jobRefusals: answer.jobRefusals }
    : refusal;
}

/**
 * {@link proposalRefusalForOrganization} for one organization, in the shape
 * the proposal writers take as `organizationRefusal` — the organization's
 * twin of {@link proposalJobRefusalFor}, handed over as it is for the same
 * reason.
 */
export function proposalOrganizationRefusalFor(organizationId: string) {
  return (db?: unknown, hasChosenJobs = false) =>
    proposalRefusalForOrganization(organizationId, db, hasChosenJobs);
}

/**
 * The job's arm of the same question, for the act of starting: does the
 * organization accept a new relationship on THIS job now, given the places
 * the core already holds on it (the cards standing unanswered for the job,
 * ADR-0235 §1)? The match draw's seam, and the job room's band read with
 * `heldPlaces` 0. Community accepts before any read; a module that throws
 * rejects the route — whether an answer it cannot produce means accept is
 * the module's own rule.
 */
export async function isJobExcluded(
  organizationId: string,
  jobId: string,
  heldPlaces: number,
  db?: unknown,
): Promise<boolean> {
  return !(
    await acceptsNewRelationship({
      organizationId,
      action: "start",
      jobId,
      heldPlaces,
      ...handle(db),
    })
  ).accepts;
}

/**
 * The proposal writer's job arm (`proposeJobs`'s `jobRefusal`): the same
 * question for the act of proposing, on one job. `null` accepts; a refusal
 * is handed to the writer as the module gave it, and the writer throws it
 * verbatim, relayed, naming the job — the route answers 409 on `relayed`.
 */
export async function proposalRefusalForJob(
  organizationId: string,
  jobId: string,
  db?: unknown,
): Promise<RelationshipRefusal | null> {
  const answer = await acceptsNewRelationship({
    organizationId,
    action: "propose",
    jobId,
    ...handle(db),
  });
  return answer.accepts ? null : answer.refusal;
}

/**
 * {@link proposalRefusalForJob} for one organization, in the shape the
 * proposal writers take as `jobRefusal`: the writer calls it per job with its
 * own transaction, and the handle goes onto the question. Handed to the
 * writer as it is — a closure written at the call site would have to
 * remember the second argument.
 */
export function proposalJobRefusalFor(
  organizationId: string,
): (jobId: string, db?: unknown) => Promise<RelationshipRefusal | null> {
  return (jobId, db) => proposalRefusalForJob(organizationId, jobId, db);
}
