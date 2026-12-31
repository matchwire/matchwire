import type { CandidacyState } from "./candidacy";
import type { InterestKind, MatchOutcomeKind, Provenance } from "./capture";

/**
 * The candidacy → capture-layer mapping convention (ADR-0066).
 *
 * Declarative and exhaustive over the eight candidacy states (the
 * `Record<CandidacyState, …>` type makes a missing state a compile error),
 * with every emitted value typed against the capture enums so the
 * convention cannot drift from the gate. Writers entering a candidacy state
 * emit exactly the capture rows listed here — non-mapping states are listed
 * explicitly so a missing event is a decision, not an omission.
 */

/** `interests.direction` value set (mirrors `packages/db`'s column type). */
export type InterestDirection = "person_to_job" | "job_to_person";

/** Entering the state emits an `interests` row. */
export interface InterestsCaptureMapping {
  capture: "interests";
  kind: InterestKind;
  direction: InterestDirection;
  provenance: Provenance;
}

/** The transition records the actor. The outcome records what happened. */
export interface MatchOutcomesCaptureMapping {
  capture: "match_outcomes";
  kind: MatchOutcomeKind;
}

/** Entering the state is a pipeline move: deliberately no capture event. */
export interface NoCaptureMapping {
  capture: "none";
}

export type CandidacyCaptureMapping =
  | InterestsCaptureMapping
  | MatchOutcomesCaptureMapping
  | NoCaptureMapping;

/**
 * What each candidacy state emits into the capture layer on entry.
 * Exhaustive by construction — extending `candidacyStateSchema` without
 * extending this table is a compile error.
 */
export const CANDIDACY_CAPTURE_MAP: Readonly<Record<CandidacyState, CandidacyCaptureMapping>> = {
  // The selection record opens after the pair is mutual (the employer's first
  // interview-slot proposal), so the entrance never composes an interests
  // row: both strong verbs already stand in the stream.
  applied: { capture: "none" },
  screening_passed: { capture: "none" },
  interviewing: { capture: "none" },
  offered: { capture: "none" },
  accepted: {
    capture: "match_outcomes",
    kind: "agreed",
  },
  converted: {
    capture: "match_outcomes",
    kind: "hired",
  },
  withdrawn: { capture: "match_outcomes", kind: "withdrawn" },
  declined: { capture: "match_outcomes", kind: "declined" },
};
