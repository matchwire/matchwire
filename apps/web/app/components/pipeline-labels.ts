import {
  CANDIDACY_TRANSITIONS,
  type CandidacyState,
  candidacyStateSchema,
  type InterviewSlotResponse,
  type InterviewSlotStatus,
  type RequisitionState,
} from "@matchwire/schema";
import type { TFunction } from "i18next";

export { pipelineRefusalLabel } from "./decision-refusal-text";

/**
 * Client-safe employer-pipeline display helpers. Label maps are typed `Record<…, string>` so extending a
 * machine without a label is a compile error. Only types are imported from `pipeline.server` (erased
 * client-side). Values live in the `pipeline` catalog; lookups are t-taking builders (docs/i18n.md conversion
 * recipe ②).
 */

/** The 8 candidacy states in machine order — the board's column order. */
export const CANDIDACY_MACHINE_ORDER: readonly CandidacyState[] = candidacyStateSchema.options;

/**
 * Employer transitions derive directly from the machine, excluding
 * `withdrawn` because it is the candidate's verb and `converted` because it
 * requires the dedicated dated registration card. Buttons render this
 * allowlist rather than a hand-maintained copy.
 */
export function employerTransitions(state: CandidacyState): readonly CandidacyState[] {
  return CANDIDACY_TRANSITIONS[state].filter((to) => to !== "withdrawn" && to !== "converted");
}

function requisitionStateLabels(t: TFunction): Record<RequisitionState, string> {
  return {
    open: t("pipeline:requisitionState.open"),
    on_hold: t("pipeline:requisitionState.on_hold"),
    filled: t("pipeline:requisitionState.filled"),
    closed: t("pipeline:requisitionState.closed"),
  } satisfies Record<RequisitionState, string>;
}

export function requisitionStateLabel(t: TFunction, state: RequisitionState): string {
  return requisitionStateLabels(t)[state];
}

function slotStatusLabels(t: TFunction): Record<InterviewSlotStatus, string> {
  return {
    proposed: t("pipeline:slotStatus.proposed"),
    confirmed: t("pipeline:slotStatus.confirmed"),
    cancelled: t("pipeline:slotStatus.cancelled"),
  } satisfies Record<InterviewSlotStatus, string>;
}

export function slotStatusLabel(t: TFunction, status: InterviewSlotStatus): string {
  return slotStatusLabels(t)[status];
}

/**
 * Employer-view candidate response, including `null` as unanswered so every
 * pipeline chip has a label.
 */
export function slotResponseStateLabel(
  t: TFunction,
  response: InterviewSlotResponse | null,
): string {
  if (response === null) return t("pipeline:slotResponse.none");
  const labels = {
    accepted: t("pipeline:slotResponse.accepted"),
    declined: t("pipeline:slotResponse.declined"),
  } satisfies Record<InterviewSlotResponse, string>;
  return labels[response];
}
