import { acceptsNewRelationship, type RelationshipRefusal } from "@matchwire/edition";
import { type AnyDb, getDb, getRequisitionState } from "@matchwire/db";
import { ToolRefusedError } from "./tool";
import type { ToolErrorPayload } from "./tool-error";

/**
 * Whether NEW matching is paused for the organization: the one question of
 * the organization relationship gate, asked for the act of starting a
 * relationship (ADR-0133). Community accepts before any read; a registered
 * module answers, and why it refuses stays on its side — this tier reads
 * the verdict alone here, and relays the module's own words below.
 *
 * `db` is the transaction of a writer or a read that asks from inside one
 * (the interest verb, the job frame): it rides the question, so a module
 * that reads to answer reads through it rather than on a second connection
 * (ADR-0265). The same holds for every helper below that takes one; a caller
 * outside any transaction passes none.
 */
export async function isNewMatchingPaused(organizationId: string, db?: unknown): Promise<boolean> {
  return !(await acceptsNewRelationship({ organizationId, action: "start", ...handle(db) }))
    .accepts;
}

/** Keep the module's reasons out of discovery. Only the owner and job IDs matter. */
export async function discoveryExclusion(
  organizationId: string,
  db?: unknown,
): Promise<boolean | ReadonlySet<string>> {
  const answer = await acceptsNewRelationship({
    organizationId,
    action: "start",
    includeJobRefusals: true,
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
 * The organization's arm for the act of starting, as the module gave it:
 * the same one question {@link isNewMatchingPaused} asks, answered with the
 * refusal instead of the verdict. `null` accepts; a refusal is the module's
 * `reason` word and its sentence, verbatim, for the readers that say why —
 * the tool refusal below, and the empty answer `list_matched_candidates`
 * gives while the organization accepts no new relationship.
 */
export async function startRefusalForOrganization(
  organizationId: string,
): Promise<RelationshipRefusal | null> {
  const answer = await acceptsNewRelationship({ organizationId, action: "start" });
  return answer.accepts ? null : answer.refusal;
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
 * Refuse `match` for a job that is on hold, filled or closed. An empty result
 * would read as "nobody fits", and the state is the organization's own
 * knowledge, so the refusal names it. The caller resolves the job's visibility
 * first: a job it cannot see must not reach this as itself, or the answer
 * would tell that the job exists.
 */
export async function assertJobRecruiting(
  db: AnyDb,
  organizationId: string,
  jobId: string,
): Promise<void> {
  if ((await getRequisitionState(db, { organizationId }, jobId)) !== "open") {
    throw new ToolRefusedError("this job is not recruiting now: on hold, filled or closed", {
      code: "refused",
      reason: "not_accepting",
    });
  }
}

/**
 * Refuse the tool call while the organization accepts no new relationship:
 * the module's refusal thrown as it came — its `reason` word and its
 * sentence verbatim — the same shape as the job's arm below. Community
 * passes before any read.
 */
export async function assertNewMatchingNotPaused(organizationId: string): Promise<void> {
  const refusal = await startRefusalForOrganization(organizationId);
  if (refusal !== null) {
    throw new ToolRefusedError(refusal.message, { code: "refused", reason: refusal.reason });
  }
}

/**
 * The job's arm of the same question, for the act of starting: does the
 * organization accept a new relationship on THIS job now? Community accepts
 * before any read. A registered module's refusal is thrown as it came —
 * its `reason` word and its sentence verbatim — so an agent reading the
 * envelope learns that only this job is closed, in the module's own words;
 * a module that throws rejects this tier too (the fail-soft rule, if any,
 * is the module's own).
 */
export async function assertAcceptsNewRelationshipForJob(
  organizationId: string,
  jobId: string,
): Promise<void> {
  const answer = await acceptsNewRelationship({ organizationId, action: "start", jobId });
  if (!answer.accepts) {
    throw new ToolRefusedError(answer.refusal.message, {
      code: "refused",
      reason: answer.refusal.reason,
    });
  }
}

/**
 * The match draw's seam (the candidate's round, ADR-0235 §1): the same
 * question for the act of starting, with the places the core already holds
 * on the job. `true` leaves the job in the reserve's tail.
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
 * verbatim, relayed, naming the job.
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

/**
 * The REST mirror's view of the three employer-arm gates `match` runs — the
 * payload the tool would refuse with, or undefined when all pass. Same
 * asserts in the same order: the job's own state before the edition is asked,
 * then the organization's arm (the module's own refusal, relayed verbatim)
 * before the job's arm. `jobId` is the id the mirror resolved for this
 * viewer, as {@link assertJobRecruiting} requires. A module that throws on
 * either is thrown through unchanged: the mirror fails the way the tool
 * fails, never as an open gate. The mirror reports the payload rather than catching the tool's own throw at its call site, so
 * `ToolRefusedError`s from OTHER checks in the route (an organization-less
 * `employerViewer`) keep their own status.
 */
export async function matchingPauseRefusal(
  organizationId: string,
  jobId: string,
): Promise<ToolErrorPayload | undefined> {
  try {
    await assertJobRecruiting(getDb(), organizationId, jobId);
    await assertNewMatchingNotPaused(organizationId);
    await assertAcceptsNewRelationshipForJob(organizationId, jobId);
    return undefined;
  } catch (error) {
    if (error instanceof ToolRefusedError) return error.payload;
    throw error;
  }
}
