import {
  type CandidateProfile,
  type JobConditionClassification,
  type JobConditionRule,
  judgeJobConditionRule,
  type OccupationNamesById,
} from "@matchwire/schema";

/**
 * The registered-conditions row of the staff comparison surfaces: one
 * `job_conditions` row → one display row carrying the ORIGINAL TEXT and one
 * state word. The state is the engine's own three-valued reading per rule
 * (`judgeJobConditionRule`, the conjunction the SQL twin fires on `true`) for
 * a live `auto` row; a paused `auto` row says so instead of judging (the
 * engine never reads it), and every other classification is outside automatic
 * processing (D-067's quiet chip, the same word). Pure: no db, no i18n — the
 * words are the label module's, the read is the server module's, and so is
 * the occupation display-name map (`names`) the judge's occupation arm reads:
 * the person's desired occupations are numbers, judged by their rows' four
 * names; a number without a row reads `unknown` (the honest word, never
 * "does not apply").
 */

/** The five display states — the only vocabulary the wire carries. */
export type JobConditionRowState =
  | "applies"
  | "does_not_apply"
  | "unknown"
  | "not_automated"
  | "paused";

/** What travels to the surfaces: the row id, the original text, the state. NEVER the rule. */
export interface JobConditionRowView {
  id: string;
  text: string;
  state: JobConditionRowState;
}

/**
 * The structural subset of a `job_conditions` row this projection reads — a
 * `JobCondition` (`@matchwire/db`) satisfies it by shape; this module imports
 * no db.
 */
export interface JobConditionRowSource {
  id: string;
  text: string;
  classification: JobConditionClassification;
  enabled: boolean;
  rule: JobConditionRule | null;
}

const TRI_STATE = {
  true: "applies",
  false: "does_not_apply",
  unknown: "unknown",
} as const satisfies Record<ReturnType<typeof judgeJobConditionRule>, JobConditionRowState>;

/** Project rows in their input order (the choke's `position, id`); the profile is read only for live `auto` rows. */
export function jobConditionRowViews(
  profile: CandidateProfile,
  rows: readonly JobConditionRowSource[],
  names: OccupationNamesById,
): JobConditionRowView[] {
  return rows.map((row) => ({
    id: row.id,
    text: row.text,
    state:
      row.classification !== "auto" || row.rule === null
        ? "not_automated"
        : row.enabled
          ? TRI_STATE[judgeJobConditionRule(profile, row.rule, names)]
          : "paused",
  }));
}
