import { deriveOpenToSideJob, deriveOpenToWork } from "./capture";

/**
 * The candidate agent's state rule:
 * the ONE predicate that decides whether — and through which job lens — the
 * agent runs for a person.
 *
 * Intent is the two-axis derivation (ADR-0165): the job-change axis through
 * {@link deriveOpenToWork} and the side-job axis through
 * {@link deriveOpenToSideJob} — never re-implemented here. Either axis
 * outward runs the agent; an outward job-change axis grants the FULL lens,
 * while a side-job-only person runs under the `side_job_only` lens (each
 * stage that picks jobs confines itself to side-job-accepting postings — the
 * same vocabulary as the matching delivery arm; the scheduling stage answers
 * a proposed slot whatever its posting says about side work). The minimum evidence (F-10) is one
 * work-history OR education entry — the unified
 * `candidateProfileMatchReadiness` gate shared with onboarding UI and both
 * matching directions (ADR-0151 revised; two sections) — plus a completed onboarding flow.
 * Onboarding can finish with
 * neither, so
 * `persons.onboardedAt` records only that the flow was walked and no longer
 * implies material exists. A completeness score or per-section requirement
 * would be a NEW stop interlock, which PRD decision log Q3 forbids.
 *
 * Standing delegation is deliberately NOT a condition: an eligible candidate with no delegations
 * still receives jobs, with no delegated actions (PRD state rules, line 2).
 *
 * Pure and DB-free: the scan derives, it never stores a "running" flag.
 */

/** Why the agent is dormant for this person (closed vocabulary — never user-facing copy). */
export type CandidateAgentDormantReason = "intent_off" | "no_material" | "no_desired_locations";

/**
 * Which postings the running agent may touch: the full market, or only
 * side-job-accepting postings (the side-job-only participant's lens).
 */
export const CANDIDATE_AGENT_JOB_LENSES = ["full", "side_job_only"] as const;
export type CandidateAgentJobLens = (typeof CANDIDATE_AGENT_JOB_LENSES)[number];

/**
 * The matching lens the two intent axes derive (ADR-0165, ADR-0241): an
 * outward job-change axis is the FULL market (it contains the side-job-
 * accepting postings); otherwise an open side-job desire is the
 * `side_job_only` lens; neither outward is `null` — the person is outside
 * matching. The ONE home of the lens read: the run-state rule below decides
 * `intent_off` and its lens through it, and the matching-facing counts
 * (`countMarketJobsNow` in the web app) read the same function, so the
 * number a person reads and the lens the agent runs under cannot disagree.
 * Pure and total over any stored strings — both axis derivations are.
 */
export function deriveMatchingLens(input: {
  mobility?: string | null;
  sideJobDesire?: string | null;
}): CandidateAgentJobLens | null {
  if (deriveOpenToWork(input.mobility ?? undefined)) return "full";
  if (deriveOpenToSideJob(input.sideJobDesire ?? undefined)) return "side_job_only";
  return null;
}

/** The state rule's verdict: running under a lens, or dormant with exactly one reason. */
export type CandidateAgentRunState =
  | { running: true; lens: CandidateAgentJobLens }
  | { running: false; reason: CandidateAgentDormantReason };

/** The state rule's inputs, as they are stored (`resume.mobility` etc., `persons.onboarded_at`). */
export interface CandidateAgentRunStateInput {
  /**
   * The stored job-change intent (`resume -> 'mobility'`). Any string is
   * accepted — {@link deriveOpenToWork} is total, so an unset or deviant value
   * fails closed on this axis.
   */
  mobility?: string | null;
  /**
   * The stored side-job desire (`resume -> 'sideJobDesire'`). Any string is
   * accepted — {@link deriveOpenToSideJob} is total; only `"open"` counts.
   */
  sideJobDesire?: string | null;
  /** `persons.onboarded_at` — `null` means the person never walked the flow to its end. */
  onboardedAt?: Date | null;
  /**
   * Use the same stored profile for readiness and mobility. Only work or education counts
   * as material.
   */
  hasProfileMaterial: boolean;
  /**
   * Whether the stored profile carries at least one desired work location
   * (`resume.desiredLocations` non-empty). REQUIRED, not optional:
   * the compiler enumerates every call seat, so no consumer can silently
   * keep matching a person whose locations are unset. Callers derive it as
   * `(profile?.desiredLocations?.length ?? 0) > 0` from the same row they
   * read `mobility` from; the eligibility seam's SQL arm is its hand-mirror.
   */
  hasDesiredLocations: boolean;
}

/**
 * What matching needs of a candidate before it runs, in the order in which the person controls them:
 * an intent axis that is outward, one work-history or education entry, a desired work location and a
 * finished setup. A closed vocabulary that a connected AI reads on the profile read, never screen copy.
 */
export const CANDIDATE_MATCHING_NEEDS = ["intent", "entry", "desired_location", "setup"] as const;

/** One need of matching (see {@link CANDIDATE_MATCHING_NEEDS}). */
export type CandidateMatchingNeed = (typeof CANDIDATE_MATCHING_NEEDS)[number];

/**
 * Every need of matching that the stored person does not meet, in the order of
 * {@link CANDIDATE_MATCHING_NEEDS}. Empty exactly when the agent runs: the run-state rule below answers
 * from this list, so the two cannot disagree.
 */
export function deriveUnmetMatchingNeeds(
  input: CandidateAgentRunStateInput,
): CandidateMatchingNeed[] {
  const unmet: Record<CandidateMatchingNeed, boolean> = {
    intent: deriveMatchingLens(input) === null,
    entry: !input.hasProfileMaterial,
    desired_location: !input.hasDesiredLocations,
    setup: input.onboardedAt === undefined || input.onboardedAt === null,
  };
  return CANDIDATE_MATCHING_NEEDS.filter((need) => unmet[need]);
}

/**
 * Derive whether — and through which lens — the candidate agent runs.
 *
 * Precedence: `intent_off` → `no_material` → `no_desired_locations` — the
 * dormant reason names the axes in the order the person controls them
 * (intent → evidence → preferences), so a person who never opted in reads as `intent_off`
 * rather than either later reason. Both the unfinished flow and a profile with no entry read as
 * `no_material`: the walk starts only once real material exists. An outward job-change axis dominates
 * the lens (the full market contains the side-job-accepting postings).
 */
export function deriveCandidateAgentRunState(
  input: CandidateAgentRunStateInput,
): CandidateAgentRunState {
  const lens = deriveMatchingLens(input);
  const lacks = deriveUnmetMatchingNeeds(input);
  if (lens === null || lacks.includes("intent")) {
    return { running: false, reason: "intent_off" };
  }
  if (lacks.includes("entry") || lacks.includes("setup")) {
    return { running: false, reason: "no_material" };
  }
  // Desired locations are the third interlock: a person who never
  // said WHERE they would work enters no new matching — the home surface
  // names this exact reason so the next step is "set your locations".
  if (lacks.includes("desired_location")) {
    return { running: false, reason: "no_desired_locations" };
  }
  return { running: true, lens };
}
