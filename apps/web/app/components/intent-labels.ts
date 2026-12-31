import type { MobilityLevel, SideJobDesire } from "@matchwire/schema";
import type { TFunction } from "i18next";

/**
 * Client-safe intent display helpers backed by the `intent` catalog.
 */

/** Labels for the three mobility levels, lowest first. */
export function mobilityLabels(t: TFunction): Record<MobilityLevel, string> {
  return {
    not_looking: t("intent:mobility.not_looking"),
    open_to_move: t("intent:mobility.open_to_move"),
    actively_looking: t("intent:mobility.actively_looking"),
  } satisfies Record<MobilityLevel, string>;
}

/**
 * Labels a mobility value. Legacy side-job values remain schema-valid until
 * type narrowing but render as unset rather than exposing raw vocabulary the
 * editor cannot produce. The write choke normalizes them on the next save.
 */
export function mobilityLabel(t: TFunction, value: string | undefined): string {
  const unset = t("intent:mobility.unset");
  if (value === undefined) return unset;
  const labels: Readonly<Record<string, string>> = mobilityLabels(t);
  return Object.hasOwn(labels, value) ? (labels[value] ?? unset) : unset;
}

/**
 * Labels the side-job desire from its own axis alone: two stored values, two
 * names. The job-change axis is a separate row and never renames this one.
 */
export function sideJobDesireLabel(t: TFunction, desire: SideJobDesire): string {
  return desire === "not_open" ? t("intent:sideJob.not_open") : t("intent:sideJob.open");
}

/**
 * Own-view labels for the interest verbs a face names. The weak `saved` has
 * no label here: the star with its word is that mark's one face (D-153).
 */
function interestVerbLabels(t: TFunction): Record<string, string> {
  return {
    interested: t("intent:interestVerb.interested"),
    not_interested: t("intent:interestVerb.not_interested"),
    dismissed: t("intent:interestVerb.dismissed"),
    withdrawn: t("intent:interestVerb.withdrawn"),
    declined: t("intent:interestVerb.declined"),
  };
}

export function interestVerbLabel(t: TFunction, kind: string | undefined): string {
  if (kind === undefined) return "";
  return interestVerbLabels(t)[kind] ?? kind;
}

/** User-facing messages for the choke point's typed refusals. */
export function refusalLabels(t: TFunction): Record<string, string> {
  return {
    job_not_found: t("intent:refusal.job_not_found"),
    person_not_found: t("intent:refusal.person_not_found"),
    job_not_published: t("intent:refusal.job_not_published"),
    job_not_accepting: t("intent:refusal.job_not_accepting"),
    rationale_not_allowed: t("intent:refusal.rationale_not_allowed"),
    kind_direction_mismatch: t("intent:refusal.kind_direction_mismatch"),
    occurred_at_out_of_order: t("intent:refusal.occurred_at_out_of_order"),
    pair_not_formed: t("intent:refusal.pair_not_formed"),
    refused_organization: t("intent:refusal.refused_organization"),
    no_open_proposal: t("intent:refusal.no_open_proposal"),
    // The match card's undo (ADR-0235 §2): mutual interest is a fixed fact.
    already_mutual: t("intent:refusal.already_mutual"),
  };
}

export function refusalLabel(t: TFunction, reason: string): string {
  return refusalLabels(t)[reason] ?? t("intent:refusal.fallback", { reason });
}

/**
 * The employer's proposal refusals (product canon §3 4.): a job the person's
 * conditions exclude says only that a proposal is unavailable — and so does a person who
 * refused the company, because the refusal is the person's own knowledge and
 * stays invisible on the employer side (ADR-0137). A job that is on hold,
 * filled or closed is the employer's own fact, so its refusal says so. A reason the one question
 * RELAYED from a module is not labelled here: the action asks the text point
 * for its sentence (../proposal-refusal.server), which this module, loaded by
 * the browser too, cannot. Any other word reaches the generic sentence.
 */
export function proposalRefusalLabel(t: TFunction, reason: string, terms = false): string {
  switch (reason) {
    case "cannot_propose":
    case "refused_organization":
      return t("intent:refusal.cannot_propose");
    case "already_proposed":
      // The terms row names its own standing question.
      return terms
        ? t("intent:refusal.already_proposed_terms")
        : t("intent:refusal.already_proposed");
    case "not_accepting":
      return t("pipeline:refusal.not_accepting");
    default:
      return refusalLabel(t, reason);
  }
}
