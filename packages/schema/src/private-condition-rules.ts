import { z } from "zod";
import { employmentTypeSchema, remoteWorkSchema } from "./candidate";
import { type JobPosting, jobLocationsOf } from "./job";
import type { JobFrame } from "./job-frame";
import { onSiteWithinLocations } from "./job-search";
import { locationPreferenceSchema } from "./location";
import { type OccupationNamesById, occupationNamesContainTerm } from "./occupation";
import {
  PRIVATE_CONDITION_CONCEPT_TAGS_MAX,
  conditionConceptTagSchema,
  privateConditionClassificationSchema,
} from "./private-conditions";

/**
 * The deterministic rule vocabulary of the private-conditions compile lane (ADR-0167).
 *
 * A condition row classified `auto` carries EXACTLY ONE rule from this closed vocabulary. The save-time
 * classifier is the ONLY place an LLM touches conditions; everything in this module is pure and total, and
 * the engine (scan/assess) runs nothing else. Translation is faithful or abandoned: a sentence the
 * vocabulary cannot carry exactly is classified away from `auto` — never approximated into a rule.
 *
 * Two effects only (ADR-0093 assumption 8 — the person's own deterministic rules may EXPAND the autonomous
 * set, an LLM verdict never can):
 * - `relax_*` — weaken one base-frame axis, optionally under a scope (e.g. accept JPY 8 million a year for engineering roles).
 * - `reject` — drop postings that definitively match a predicate (e.g. reject jobs that are not fully remote): the
 *   matching engine's eligibility seam reads the rule in SQL (`privateConditionRejectSql`, `@matchwire/db`,
 *   the twin of `rejectRuleOutcome`) and serves the pair in neither direction. Nothing is sent to
 *   anyone on a rule's behalf (ADR-0167).
 *
 * Evaluation is three-valued (`true` / `false` / `unknown`): an undisclosed posting field NEVER fires a rule
 * in either direction. The engine reads the predicates in SQL and folds `unknown` into "not rejected" and
 * "not relaxed"; the evaluation below stays the TS reference the SQL twin is pinned against.
 */

const CURRENCY_PATTERN = /^[A-Z]{3}$/;

/**
 * Occupation scope term — matched by normalized containment against the occupation labels of whichever
 * side the rule reads.
 *
 * SIDE-NEUTRAL WORDING, deliberately. This module's `.describe()` text is not documentation: it is handed
 * verbatim to BOTH classifiers as the tool grammar (`zodSchema(…, { useReferences: true })`). The
 * candidate lane reads a POSTING; the job-conditions lane reads the CANDIDATE's registered
 * preferences with the same predicates. Naming one side here contradicted the other side's prompt inside
 * the same request, so every shared description names the AXIS and lets the prompt name the side.
 */
const occupationTermSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .describe(
    "One occupation term (e.g. エンジニア, engineer) — matched by normalized substring against the occupation labels of the side the prompt names.",
  );

/**
 * The closed predicate vocabulary — deterministic posting fields only. Used as a `relax_*` rule's `scope`
 * and a `reject` rule's `when` (conjunction). Every field can be undisclosed on a posting, so every
 * predicate evaluates three-valued.
 */
export const conditionRulePredicateSchema = z
  .discriminatedUnion("field", [
    z.strictObject({
      field: z.literal("occupation"),
      anyOfTerms: z
        .array(occupationTermSchema)
        .min(1)
        .max(8)
        .describe("Terms in both the person's language and English when both are natural."),
    }),
    z.strictObject({
      field: z.literal("remote"),
      anyOf: z
        .array(remoteWorkSchema)
        .min(1)
        .max(2)
        .describe('Matching remote modes; "not fully remote" is ["none", "hybrid"].'),
    }),
    z.strictObject({
      field: z.literal("employmentType"),
      anyOf: z.array(employmentTypeSchema).min(1).max(4),
    }),
    z.strictObject({
      field: z.literal("location"),
      anyOf: z
        .array(locationPreferenceSchema)
        .min(1)
        .max(8)
        .describe(
          "ISO country (JP) or region (JP-13) codes matched against the work-location list of the side the prompt names.",
        ),
    }),
    z.strictObject({
      field: z.literal("annualSalary"),
      currency: z.string().max(3).regex(CURRENCY_PATTERN).describe("ISO 4217, e.g. JPY."),
      op: z
        .enum(["gte", "lt"])
        .describe("Compare the annual salary figure of the side the prompt names against amount."),
      amount: z.number().int().nonnegative().describe("Annual amount in raw currency units."),
    }),
  ])
  .describe(
    "One deterministic predicate over a single axis. When the side being read leaves the axis undisclosed or unregistered, it evaluates UNKNOWN, never a match.",
  );
export type ConditionRulePredicate = z.infer<typeof conditionRulePredicateSchema>;

const scopeSchema = z
  .array(conditionRulePredicateSchema)
  .max(3)
  .describe("Conjunction of predicates gating the relaxation; [] = unconditional.");

/**
 * The compiled rule — a flat closed union (kept small and fully required: Anthropic's strict tool grammar
 * rejects large optional-heavy schemas). `kind` encodes effect × axis.
 */
export const privateConditionRuleSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("relax_salary"),
      accept: z.strictObject({
        currency: z.string().max(3).regex(CURRENCY_PATTERN),
        min: z
          .number()
          .int()
          .nonnegative()
          .describe("The weakened annual lower bound the person accepts, in raw currency units."),
      }),
      scope: scopeSchema,
    }),
    z.strictObject({
      kind: z.literal("relax_workstyle"),
      accept: z
        .array(remoteWorkSchema)
        .min(1)
        .max(2)
        .describe("Remote modes additionally accepted (beyond the base frame)."),
      scope: scopeSchema,
    }),
    z.strictObject({
      kind: z.literal("relax_location"),
      accept: z
        .array(locationPreferenceSchema)
        .min(1)
        .max(8)
        .describe("Locations additionally accepted (beyond the base frame)."),
      scope: scopeSchema,
    }),
    z.strictObject({
      kind: z.literal("reject"),
      when: z
        .array(conditionRulePredicateSchema)
        .min(1)
        .max(3)
        .describe(
          "Conjunction — the posting is skipped only when EVERY predicate definitively matches.",
        ),
    }),
  ])
  .describe(
    "One compiled deterministic rule: weaken one frame axis under a scope, or reject on a predicate.",
  );
export type PrivateConditionRule = z.infer<typeof privateConditionRuleSchema>;

/**
 * The save-time classifier's full output for ONE condition (the provider's structured-output contract):
 * classification,
 * concept tags, and — exactly when `auto` — the compiled rule. Zod is the closed-vocabulary gate: anything
 * outside it is a failed classification (typed 400, row not saved), never a coerced row.
 */
export const privateConditionCompileResultSchema = z
  .strictObject({
    classification: privateConditionClassificationSchema,
    conceptTags: z.array(conditionConceptTagSchema).max(PRIVATE_CONDITION_CONCEPT_TAGS_MAX),
    rule: privateConditionRuleSchema.nullable(),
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
  .describe(
    "Save-time compile result for one condition: classification + concept tags (+ rule iff auto).",
  );
export type PrivateConditionCompileResult = z.infer<typeof privateConditionCompileResultSchema>;

/* -------------------------------------------------------------------------------------------------
 * Deterministic evaluation — three-valued, pure, total.
 * ------------------------------------------------------------------------------------------------- */

/**
 * Three-valued predicate result: an undisclosed field is `unknown`, never a match or a mismatch. Shared with
 * the job-side mirror (`job-condition-rules.ts`), which reads the same predicate vocabulary against the
 * candidate's registered preferences instead of a posting.
 */
export type Tri = "true" | "false" | "unknown";

/** Conjunction over three values: `false` dominates, then `unknown`, then `true`. */
export const triAll = (values: readonly Tri[]): Tri => {
  if (values.some((value) => value === "false")) return "false";
  if (values.some((value) => value === "unknown")) return "unknown";
  return "true";
};

/** The posting's annualized base salary, or `undefined` when no honest annual figure exists (HOUR, absent). */
function annualBaseSalary(posting: JobPosting): { currency: string; annual: number } | undefined {
  const base = posting.baseSalary;
  if (base === undefined) return undefined;
  const ceiling = base.max ?? base.min;
  if (ceiling === undefined || base.unit === "HOUR") return undefined;
  return { currency: base.currency, annual: base.unit === "MONTH" ? ceiling * 12 : ceiling };
}

/**
 * Evaluate ONE predicate against a posting — three-valued (see the module docblock). `names` is the
 * display-name map the `occupation` arm reads (`occupationNamesContainTerm`): a posting's occupation is a
 * NUMBER, and the rule's terms are matched against that row's four display names, never the stored
 * `name`. The caller resolves it once (`getOccupationNames(db, { ids, locale: "all" })` in
 * `@matchwire/db`) — REQUIRED, not defaulted: a defaulted empty map would turn every occupation row
 * silently `unknown`. No `occupations` key is `unknown` (unclassified); a row-less number is `unknown`
 * as the function says.
 */
export function evaluateConditionPredicate(
  posting: JobPosting,
  predicate: ConditionRulePredicate,
  names: OccupationNamesById,
): Tri {
  switch (predicate.field) {
    case "occupation": {
      if (posting.occupations === undefined) return "unknown";
      return occupationNamesContainTerm(posting.occupations, names, predicate.anyOfTerms);
    }
    case "remote": {
      if (posting.remote === undefined) return "unknown";
      return predicate.anyOf.includes(posting.remote) ? "true" : "false";
    }
    case "employmentType": {
      if (posting.employmentType === undefined) return "unknown";
      return predicate.anyOf.includes(posting.employmentType) ? "true" : "false";
    }
    case "location": {
      const locations = jobLocationsOf(posting);
      if (locations.length === 0) return "unknown";
      return onSiteWithinLocations(locations, predicate.anyOf) ? "true" : "false";
    }
    case "annualSalary": {
      const salary = annualBaseSalary(posting);
      if (salary === undefined) return "unknown";
      if (salary.currency !== predicate.currency) return "false";
      return (
        predicate.op === "gte"
          ? salary.annual >= predicate.amount
          : salary.annual < predicate.amount
      )
        ? "true"
        : "false";
    }
  }
}

/**
 * Fold the enabled `reject` rules over one posting: `reject` = some rule's conjunction is definitively true
 * — the verdict the engine's eligibility seam computes in SQL (`privateConditionRejectSql`,
 * `@matchwire/db`; the db-int matrix pins the two equal, so this fold is the seam's TS
 * reference, never a second
 * enforcement point); `unknown` = no definite hit but an undisclosed field could complete one (never drops —
 * the seam folds it into "not rejected"); `none` = every rule definitively misses. `names` is the
 * occupation display-name map every predicate reads (`evaluateConditionPredicate`).
 */
export function rejectRuleOutcome(
  posting: JobPosting,
  rules: readonly PrivateConditionRule[],
  names: OccupationNamesById,
): "reject" | "unknown" | "none" {
  let sawUnknown = false;
  for (const rule of rules) {
    if (rule.kind !== "reject") continue;
    const verdict = triAll(
      rule.when.map((predicate) => evaluateConditionPredicate(posting, predicate, names)),
    );
    if (verdict === "true") return "reject";
    if (verdict === "unknown") sawUnknown = true;
  }
  return sawUnknown ? "unknown" : "none";
}

/**
 * The base frame loosened by ONE relax rule. It reads the rule's `accept` only: the result is meant for the
 * jobs that meet the rule's `scope`, and the caller must test that scope for each job (`framePredicates` in
 * `@matchwire/db` does so in SQL). Never fold several rules into one frame, because each has its own scope.
 *
 * Each kind loosens its own axis and never narrows it:
 * - salary: lower an existing per-currency row's `min`; a currency without a base row already carries no
 *   condition for that currency (never narrowed by adding one).
 * - workstyle: OR the accepted modes into `officeModes`.
 * - location: append accepted entries; an empty base list means "no condition" and stays empty (widest).
 */
export function relaxFrame(frame: JobFrame, rule: PrivateConditionRule): JobFrame {
  switch (rule.kind) {
    case "relax_salary": {
      const { currency, min } = rule.accept;
      return {
        ...frame,
        salaryRows: frame.salaryRows.map((row) =>
          row.currency === currency && min < row.min ? { ...row, min } : row,
        ),
      };
    }
    case "relax_workstyle": {
      const officeModes = { ...frame.officeModes };
      for (const mode of rule.accept) officeModes[mode] = true;
      return { ...frame, officeModes };
    }
    case "relax_location": {
      if (frame.locations.length === 0) return frame;
      return { ...frame, locations: [...new Set([...frame.locations, ...rule.accept])] };
    }
    case "reject":
      return frame;
  }
}
