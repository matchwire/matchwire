import type { CandidatePostingAssessment } from "@matchwire/schema";
import type { TFunction } from "i18next";
import type { JobConditionRowState } from "../lib/job-condition-rows";

/**
 * THE display vocabulary of the five-axis candidate⇄posting assessment: the
 * candidate room's comparison table and the employer advance decision surfaces render
 * the SAME schema-fold output through THIS one (axis, verdict) → word
 * mapping, so one judgment can never wear two words. Display-only: this
 * module never judges — verdicts arrive computed, and no fold or predicate
 * is called here.
 */

/** Display the five axes in the same order on both screens. */
export const ASSESSMENT_AXES = [
  "occupation",
  "location",
  "salary",
  "workstyle",
  "employment",
] as const;

/** One display axis of the assessment (= the fold's own keys). */
export type AssessmentAxis = (typeof ASSESSMENT_AXES)[number];

/** The catalog-key vocabulary under `candidates:room.verdict.*`. */
export type AssessmentVerdictKey =
  | "match"
  | "inside"
  | "overlap"
  | "outside"
  | "noOverlap"
  | "noCondition"
  | "noRowForCurrency"
  | "notDeclared";

/**
 * The (axis, verdict) → catalog-key mapping. Per-axis wording is deliberate:
 * range containment (location, salary) and set intersection (occupation,
 * employment) keep distinct verdict VALUES but share the displayed word
 * (match / mismatch — the comparison-verdict family, `locales-vocab.test.ts`);
 * the workstyle axis compares two ranges for overlap. `notDeclared`
 * is ONE word on every axis — an unknown never wears a mismatch word.
 */
export const ASSESSMENT_VERDICT_KEYS: {
  [Axis in AssessmentAxis]: Record<CandidatePostingAssessment[Axis], AssessmentVerdictKey>;
} = {
  occupation: {
    match: "match",
    outside: "outside",
    no_condition: "noCondition",
    not_declared: "notDeclared",
  },
  location: {
    inside: "inside",
    outside: "outside",
    no_condition: "noCondition",
    not_declared: "notDeclared",
  },
  salary: {
    inside: "inside",
    outside: "outside",
    no_condition: "noCondition",
    no_row_for_currency: "noRowForCurrency",
    not_declared: "notDeclared",
  },
  workstyle: {
    inside: "overlap",
    outside: "noOverlap",
    no_condition: "noCondition",
    not_declared: "notDeclared",
  },
  // Employment reverses the roles. The posting may omit its type and the
  // candidate may accept any type. Use the occupation keys for set membership (`match`
  // / `outside`).
  employment: {
    match: "match",
    outside: "outside",
    no_condition: "noCondition",
    not_declared: "notDeclared",
  },
};

/** Every verdict word, catalog-resolved (keys enumerated for the extractor). */
export function assessmentVerdictLabels(t: TFunction): Record<AssessmentVerdictKey, string> {
  return {
    match: t("candidates:room.verdict.match"),
    inside: t("candidates:room.verdict.inside"),
    overlap: t("candidates:room.verdict.overlap"),
    outside: t("candidates:room.verdict.outside"),
    noOverlap: t("candidates:room.verdict.noOverlap"),
    noCondition: t("candidates:room.verdict.noCondition"),
    noRowForCurrency: t("candidates:room.verdict.noRowForCurrency"),
    notDeclared: t("candidates:room.verdict.notDeclared"),
  };
}

/** Labels for the axis column in the comparison table. */
export function assessmentAxisLabels(t: TFunction): Record<AssessmentAxis, string> {
  return {
    occupation: t("candidates:room.matchItem.occupation"),
    location: t("candidates:room.matchItem.location"),
    salary: t("candidates:room.matchItem.salary"),
    workstyle: t("candidates:room.matchItem.workstyle"),
    employment: t("candidates:room.matchItem.employment"),
  };
}

/**
 * The registered-condition row's state words — the second vocabulary
 * this module owns, for the same two surfaces (the room's comparison table and staff
 * decision detail) over the same principle: one state, one word, one origin.
 * `notAutomated` is D-067's quiet chip word by identity of copy, so a row reads
 * the same on the registration face and on the comparison faces.
 */
export function jobConditionStateLabels(t: TFunction): Record<JobConditionRowState, string> {
  return {
    applies: t("candidates:room.conditionState.applies"),
    does_not_apply: t("candidates:room.conditionState.doesNotApply"),
    unknown: t("candidates:room.conditionState.unknown"),
    not_automated: t("candidates:room.conditionState.notAutomated"),
    paused: t("candidates:room.conditionState.paused"),
  };
}
