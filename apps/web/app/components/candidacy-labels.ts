import { ACTIVE_CANDIDACY_STATES, type CandidacyState } from "@matchwire/schema";
import type { TFunction } from "i18next";
import type { ApplicationRefusalReason } from "../applications.server";

/** True while the candidacy sits in one of the five ACTIVE states (client-safe). */
export function isActiveCandidacyState(state: CandidacyState): boolean {
  return (ACTIVE_CANDIDACY_STATES as readonly CandidacyState[]).includes(state);
}

/**
 * Display labels for the eight candidacy states. The typed `Record<CandidacyState, string>` so extending the
 * machine without a label is a compile error. Values live in the `pipeline` catalog; lookups are t-taking
 * builders (docs/i18n.md conversion recipe ②).
 */
export function candidacyStateLabels(t: TFunction): Record<CandidacyState, string> {
  return {
    applied: t("pipeline:candidacyState.applied"),
    screening_passed: t("pipeline:candidacyState.screening_passed"),
    interviewing: t("pipeline:candidacyState.interviewing"),
    offered: t("pipeline:candidacyState.offered"),
    accepted: t("pipeline:candidacyState.accepted"),
    converted: t("pipeline:candidacyState.converted"),
    withdrawn: t("pipeline:candidacyState.withdrawn"),
    declined: t("pipeline:candidacyState.declined"),
  } satisfies Record<CandidacyState, string>;
}

export function candidacyStateLabel(t: TFunction, state: CandidacyState): string {
  return candidacyStateLabels(t)[state];
}

/** User-facing messages for the choke points' typed refusals — form errors, never 500s. */
export function applicationRefusalLabel(t: TFunction, reason: ApplicationRefusalReason): string {
  const labels = {
    job_not_available: t("pipeline:applicationRefusal.job_not_available"),
    not_accepting: t("pipeline:applicationRefusal.not_accepting"),
    candidacy_not_found: t("pipeline:applicationRefusal.candidacy_not_found"),
    invalid_transition: t("pipeline:applicationRefusal.invalid_transition"),
    // Structurally unreachable from withdrawing (the floor gates `accepted`
    // only) — the typed Record demands the entry; one home per string.
    identity_closed: t("pipeline:refusal.identity_closed"),
    // The agreement seat's refusal (ADR-0229): the record is not this
    // person's proceed.
    agreement_not_available: t("pipeline:refusal.agreement_not_available"),
  } satisfies Record<ApplicationRefusalReason, string>;
  return labels[reason] ?? t("pipeline:applicationRefusal.fallback", { reason });
}
