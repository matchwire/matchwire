import { z } from "zod";
import type { CandidateProfile } from "./candidate";
import { jobConditionClassificationSchema } from "./job-conditions";
import { onSiteWithinLocations } from "./job-search";
import { type OccupationNamesById, occupationNamesContainTerm } from "./occupation";
import { officeFrequencyWithinRemote } from "./office-frequency";
import {
  type ConditionRulePredicate,
  conditionRulePredicateSchema,
  type Tri,
  triAll,
} from "./private-condition-rules";
import { resolveDesiredSalaryRows } from "./salary-rows";

/**
 * Share the predicate schema with private conditions, but evaluate it against the
 * candidate's registered preferences. Skip a candidate only when every condition matches.
 * Missing information is unknown and cannot trigger a rule. A private relaxation would
 * change which jobs candidates see and could reveal an undisclosed preference (ADR-0167).
 */

/**
 * An organization's rule holds its predicates and no effect field, because rejecting is its only
 * effect. The candidate's rule has several effects and names one in `kind`.
 */
export const jobConditionRuleSchema = z
  .strictObject({
    when: z
      .array(conditionRulePredicateSchema)
      .min(1)
      .max(3)
      .describe(
        "Conjunction over the candidate's registered preferences — the candidate is skipped only when EVERY predicate definitively matches.",
      ),
  })
  .describe("One compiled deterministic rule: reject the candidate on a predicate conjunction.");
export type JobConditionRule = z.infer<typeof jobConditionRuleSchema>;

/**
 * The save-time classifier's full output for ONE job condition (the provider's structured-output
 * contract — the seam that names the AI SDK call lives in `packages/agent`, deliberately not here,
 * because the matching guard bans that identifier from every module it scans): the
 * classification, and a rule exactly when it is `auto`.
 */
export const jobConditionCompileResultSchema = z
  .strictObject({
    classification: jobConditionClassificationSchema,
    rule: jobConditionRuleSchema.nullable(),
  })
  .superRefine((result, ctx) => {
    if ((result.classification === "auto") !== (result.rule !== null)) {
      ctx.addIssue({
        code: "custom",
        message: "auto carries exactly one rule; every other classification carries none",
        path: ["rule"],
      });
    }
  })
  .describe("Save-time compile result for one job condition: classification (+ rule iff auto).");
export type JobConditionCompileResult = z.infer<typeof jobConditionCompileResultSchema>;

/* -------------------------------------------------------------------------------------------------
 * Deterministic evaluation — three-valued, pure, total, over the candidate's registered preferences.
 * ------------------------------------------------------------------------------------------------- */

/**
 * Evaluate ONE predicate against a candidate profile — three-valued. Axis by axis, the registered
 * preference that answers it, and the `unknown` when it is not registered:
 * - `occupation` → `desiredOccupations` by NUMBER: each reference's row in `names` (the four display
 *   names, `occupationNamesContainTerm`) by normalized containment — never the stored `name`; absent or
 *   empty (no occupation preference) is `unknown`, and so is a number without a row. `names` is REQUIRED (the
 *   caller resolves it once with `getOccupationNames(db, { ids, locale: "all" })`; a defaulted empty map
 *   would turn every occupation row silently `unknown`).
 * - `remote` → `desiredOfficeFrequency` CONTAINED in the `anyOf` modes' intervals
 *   (`officeFrequencyWithinRemote`, the shared `REMOTE_MODE_LEVEL_RANGES`); a range that spills past
 *   them is `false`, the acceptance table's `confirm_point` cell included.
 * - `employmentType` → `desiredEmploymentTypes` overlap.
 * - `location` → `desiredLocations` overlapping the predicate's entries symmetrically — equal, or either
 *   side's country containing the other's region by prefix (`onSiteWithinLocations`, the candidate
 *   lane's own reading and the SQL twin's): a JP predicate meets a JP-13 wish and vice versa, and a
 *   region outside `REGION_CATALOG` still meets the wish for its country.
 * - `annualSalary` → the resolved desired-salary row in the predicate's currency, comparing its `min`
 *   (the line the person would move for); no row at all, or none in that currency, is `unknown`.
 */
export function evaluateJobConditionPredicate(
  profile: CandidateProfile,
  predicate: ConditionRulePredicate,
  names: OccupationNamesById,
): Tri {
  switch (predicate.field) {
    case "occupation": {
      const occupations = profile.desiredOccupations ?? [];
      if (occupations.length === 0) return "unknown";
      return occupationNamesContainTerm(occupations, names, predicate.anyOfTerms);
    }
    case "remote": {
      // A restriction applies only when the entire desired range is covered. Partial
      // overlap leaves acceptable options, so excluding that candidate would be too
      // broad.
      const range = profile.desiredOfficeFrequency;
      if (range === undefined) return "unknown";
      return officeFrequencyWithinRemote(range, predicate.anyOf) ? "true" : "false";
    }
    case "employmentType": {
      const types = profile.desiredEmploymentTypes;
      if (types === undefined) return "unknown";
      return predicate.anyOf.some((type) => types.includes(type)) ? "true" : "false";
    }
    case "location": {
      const locations = profile.desiredLocations;
      if (locations === undefined || locations.length === 0) return "unknown";
      // The candidate lane's symmetric prefix overlap, not the comparison table's
      // `REGION_CATALOG` expansion: identical on catalogued codes, and a region the catalog does not
      // list (`JP-99`, a region of an uncatalogued country) still meets the wish for its country —
      // the reading the SQL twin shares with `privateConditionRejectSql`'s location arm.
      return onSiteWithinLocations(locations, predicate.anyOf) ? "true" : "false";
    }
    case "annualSalary": {
      const row = resolveDesiredSalaryRows(profile).find(
        (candidate) => candidate.currency === predicate.currency,
      );
      if (row === undefined) return "unknown";
      return (predicate.op === "gte" ? row.min >= predicate.amount : row.min < predicate.amount)
        ? "true"
        : "false";
    }
  }
}

/**
 * ONE rule over one candidate, three-valued: the conjunction of its predicates (`triAll`) — `true` =
 * every predicate definitively holds (the rule fires), `false` = at least one definitively misses,
 * `unknown` = no definitive miss but an unregistered axis keeps the conjunction open. This is the
 * per-row seat of the staff comparison surfaces: the row's word is this value, never a
 * re-fold of the whole set. The conjunction itself stays here — `triAll` is not part of the barrel.
 */
export function judgeJobConditionRule(
  profile: CandidateProfile,
  rule: JobConditionRule,
  names: OccupationNamesById,
): Tri {
  return triAll(
    rule.when.map((predicate) => evaluateJobConditionPredicate(profile, predicate, names)),
  );
}

/**
 * Fold the enabled rules over one candidate — the mirror of the candidate side's `rejectRuleOutcome`:
 * `reject` = some rule's conjunction is definitively true; `unknown` = no definite hit but an
 * unregistered axis could complete one (never skips); `none` = every rule definitively misses. The
 * engine reads the `reject` half of this fold in SQL (`jobConditionRejectSql`, `@matchwire/db`
 * — job→persons only), pinned equal to `=== "reject"` over real rows by that package's db-int
 * matrix and property suites; the per-rule value the fold reads is `judgeJobConditionRule`, the
 * comparison table's row seat.
 */
export function judgeCandidateAgainstJobConditions(
  profile: CandidateProfile,
  rules: readonly JobConditionRule[],
  names: OccupationNamesById,
): "reject" | "unknown" | "none" {
  let sawUnknown = false;
  for (const rule of rules) {
    const verdict = judgeJobConditionRule(profile, rule, names);
    if (verdict === "true") return "reject";
    if (verdict === "unknown") sawUnknown = true;
  }
  return sawUnknown ? "unknown" : "none";
}
