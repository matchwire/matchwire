import {
  buildProfileMaterials,
  type CandidateProfile,
  deriveOpenToSideJob,
  deriveOpenToWork,
  JOB_FIT_PERSON_REJUDGE_MAX_ATTEMPTS,
  JOB_FIT_PERSON_REJUDGE_TASK,
  jobFitPersonRejudgeJobKey,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
  REINDEX_PERSON_TASK,
} from "@matchwire/schema";
import { ASSESSMENT_RUN_LOCALE } from "./assessment-digest";
import { enqueueJobInTx } from "./queue";
import type { Transaction } from "./transaction";

/**
 * What a profile SAVE sets in motion — the background work the one
 * save junction (`saveCandidateProfile`) asks for, inside the save's own
 * transaction, so the save and its enqueues commit or roll back together and
 * a failed enqueue fails the save (fail-closed).
 *
 * This lives OUTSIDE `candidate-profile.ts` on purpose. That module also
 * holds the matching path's profile reads and facet SQL, so the
 * registered-conditions guard (`matching-reads-registered-conditions.test.ts`) scans the whole
 * file and bans every name of the brief-derived
 * summary lane in it. The save is an EVENT whose direction is save → summary
 * (never summary → matching), and the junction names none of the lane: it
 * calls this module once. Nothing here reads a report, a criterion or a
 * model; it only enqueues, ids only.
 *
 * Three reactions, each with its own condition:
 *
 * 1. `rag:reindex_person` — always. Person-scoped payload: persons are
 *    service-global, so no organization rides the queue. The ranking
 *    recompute is chained by the reindex's completion, not from here.
 * 2. `agent:person_cycle` — unless the save is a pure intent downgrade:
 *    winding down is not a request for the agent to act.
 * 3. `agent:job_fit_person_rejudge` — only when the save changed what the
 *    company-facing fit report READS ({@link fitReportMaterialsChanged}).
 *    The report's input digest carries the profile version (its ground row
 *    shows it), so the digest short-circuit cannot absorb a save: without
 *    this condition a name-only, conditions-only or intent-only save would
 *    re-judge every pair at full price to write the same sentences. The
 *    daily floor refreshes the displayed version for those saves.
 *
 * Every profile door funnels through the one junction (web editor, section
 * saves, MCP, conditions and intent saves), so all of them are covered here.
 * `createCandidateProfile` is not a save of an existing person: it has no
 * pairs yet and does not come through this module.
 */
export async function enqueueProfileSaveReactions(
  tx: Transaction,
  input: { personId: string; previous: CandidateProfile; next: CandidateProfile },
): Promise<void> {
  const payload = { personId: input.personId };
  await enqueueJobInTx(tx, REINDEX_PERSON_TASK, payload);
  if (!isPureIntentDowngrade(input.previous, input.next)) {
    await enqueueJobInTx(tx, PERSON_CYCLE_TASK, payload, {
      jobKey: personCycleJobKey(input.personId),
    });
  }
  if (fitReportMaterialsChanged(input.previous, input.next)) {
    // ONE key per person, never one per job: consecutive saves fold into one
    // run, a save during a locked run schedules exactly one more, and this
    // writer takes no part in the lock order of the writers that key several
    // jobs at once (`consent.ts`, `impressions.ts`).
    await enqueueJobInTx(tx, JOB_FIT_PERSON_REJUDGE_TASK, payload, {
      maxAttempts: JOB_FIT_PERSON_REJUDGE_MAX_ATTEMPTS,
      jobKey: jobFitPersonRejudgeJobKey(input.personId),
    });
  }
}

/**
 * Whether the save changed the profile materials the fit judgment is built
 * from — the SAME projection the judging run hands the model
 * (`buildProfileMaterials` in the run locale: headline, self-introduction,
 * the projected work entries, the skills with their declared tier named as
 * the editor names it, languages, education, certificates,
 * projects, awards, publications, volunteering), compared in order. The full document's
 * projection is a superset of what any organization is served (the anonymous
 * arm drops the two `basics` refs), so "unchanged here" is "unchanged for
 * every organization". Deterministic and total by the projection's own
 * contract; both comparands are schema-parsed at the junction.
 *
 * Deliberately NOT a change: the name, the desired conditions, the intent
 * fields, settings — none of them is a material. A skill's proficiency IS
 * one: the fit report names the declared tier, so a tier-only save rewrites
 * it.
 */
export function fitReportMaterialsChanged(
  previous: CandidateProfile,
  next: CandidateProfile,
): boolean {
  return (
    JSON.stringify(buildProfileMaterials(previous, ASSESSMENT_RUN_LOCALE)) !==
    JSON.stringify(buildProfileMaterials(next, ASSESSMENT_RUN_LOCALE))
  );
}

/**
 * A pure intent downgrade — the one profile self-event that must NOT wake
 * the person's agent: the write changes ONLY the intent fields (`mobility`,
 * `sideJobDesire`, the stored derived `openToWork`), lowers at least one
 * derived disclosure axis true→false, and raises neither. A raise, a mixed
 * edit, or any other content change is an event the agent reacts to.
 */
function isPureIntentDowngrade(previous: CandidateProfile, next: CandidateProfile): boolean {
  const workBefore = deriveOpenToWork(previous.mobility);
  const workAfter = deriveOpenToWork(next.mobility);
  const sideBefore = deriveOpenToSideJob(previous.sideJobDesire);
  const sideAfter = deriveOpenToSideJob(next.sideJobDesire);
  const isWorkLowered = workBefore && !workAfter;
  const lowered = isWorkLowered || (sideBefore && !sideAfter);
  const isWorkRaised = !workBefore && workAfter;
  const raised = isWorkRaised || (!sideBefore && sideAfter);
  return lowered && !raised && intentStrippedDocument(previous) === intentStrippedDocument(next);
}

/**
 * The document with the intent fields removed, serialized for equality. Both
 * comparands are schema-parsed at the save junction, so key order is the
 * schema's and plain `JSON.stringify` is deterministic (the
 * `personMatchProjection` doctrine).
 */
function intentStrippedDocument(resume: CandidateProfile): string {
  const {
    mobility: _mobility,
    sideJobDesire: _sideJobDesire,
    openToWork: _openToWork,
    ...rest
  } = resume;
  return JSON.stringify(rest);
}
