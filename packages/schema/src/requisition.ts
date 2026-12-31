import { z } from "zod";

/**
 * The requisition lifecycle (ADR-0066).
 *
 * The requisition is the Workday-style "seat exists independently of any
 * person" lifecycle wrapper around the canonical `JobPosting` document. Unlike
 * the capture layer it is mutable current-state, so its lifecycle may loop
 * (reopen); the declarative table below is still the single source every
 * writer validates against.
 */

export const requisitionStateSchema = z
  .enum(["open", "on_hold", "filled", "closed"])
  .describe(
    "Hiring status. open accepts candidates, on_hold pauses hiring, filled means all openings have been filled and closed means hiring was cancelled.",
  );
export type RequisitionState = z.infer<typeof requisitionStateSchema>;

/**
 * Declarative requisition transition table: `open` ⇄ `on_hold`;
 * `open`/`on_hold` → `filled` (the seat is filled) or `closed` (cancelled);
 * `filled`/`closed` → `open` (reopen). Self-transitions never.
 */
export const REQUISITION_TRANSITIONS: Readonly<
  Record<RequisitionState, readonly RequisitionState[]>
> = {
  open: ["on_hold", "filled", "closed"],
  on_hold: ["open", "filled", "closed"],
  filled: ["open"],
  closed: ["open"],
};

export interface RequisitionStateEdge {
  from: RequisitionState;
  to: RequisitionState;
}

/** Pure predicate: is `from` → `to` an allowed requisition transition? */
export function canTransitionRequisition({ from, to }: RequisitionStateEdge): boolean {
  return REQUISITION_TRANSITIONS[from].includes(to);
}

/**
 * The facts the display derivation reads — raw seat state (ADR-0066), the ADR-0082 visibility fact, and the
 * conversion fact (candidacies `converted`, the same source as the ledger's converted-hire count).
 */
export interface JobClosureFacts {
  requisitionState: RequisitionState;
  /** published ⇔ `published_at` non-null (the ADR-0082 visibility fact). */
  published: boolean;
  /** Does this job have ≥1 candidacy in state `converted`? */
  hasConvertedHire: boolean;
}

/**
 * DISPLAY + closure-gate derivation ONLY — never feed the result into lifecycle decisions ({@link
 * canTransitionRequisition}, `ensureCandidacyCore`, `transitionRequisition`, MCP tool contracts): the raw seat state
 * stays the ONE state machine (ADR-0066). Registering a hire and unpublishing the job leave that state unchanged.
 *
 * Rules, in priority order:
 * 1. raw `filled`/`closed` → identity (the explicit lifecycle always wins);
 * 2. `!published && hasConvertedHire` → `"filled"` (display-derived fulfillment — a job that converted a hire
 *    and was unpublished; raw `open` OR `on_hold`);
 * 3. otherwise → the raw state.
 *
 * Republishing (`published: true`) dissolves rule 2 — the derivation's only exit verb is the ungated
 * re-publish.
 */
export function displayRequisitionState(facts: JobClosureFacts): RequisitionState {
  if (isClosedRequisitionState(facts.requisitionState)) return facts.requisitionState;
  if (!facts.published && facts.hasConvertedHire) return "filled";
  return facts.requisitionState;
}

/** Pure predicate: is `state` a closed-history state (`filled` | `closed`)? */
export function isClosedRequisitionState(state: RequisitionState): boolean {
  return state === "filled" || state === "closed";
}
