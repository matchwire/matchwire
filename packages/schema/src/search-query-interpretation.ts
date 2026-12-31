import { z } from "zod";
import { employmentTypeSchema } from "./candidate";
import { jobSkillsFacetSchema } from "./job-search";
import { locationPreferenceSchema } from "./location";
import { desiredOfficeFrequencySchema } from "./office-frequency";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * Interpretation contract for natural text query understanding: the Enter-confirmed free-word query's
 * interpretation, expanded onto the search override layer's family vocabulary. Every value is CANONICAL — occupation
 * numbers, ISO country/region codes, step-normalized salary floors, the office 6-level range, real employment-type
 * values, skill words as the public-job vocabulary spells them. The seam never invents vocabulary; `null` at the
 * seam boundary means "no interpretation" (the query stays a keyword).
 *
 * The mock `interpretSearchQuery` is a reference implementation, not a specification. This contract is the
 * canonical contract: interpretation has one owner, expands into chips, applies automatically, and remains
 * reversible. Failure falls back to keyword search.
 */

/**
 * Ceiling for the residual keyword (ADR-0153, SHORT tier). The input query is
 * already capped at 200 characters by the web tier, so an honest residual —
 * a subset of the input plus unresolved-term joins — never reaches 256;
 * only a misbehaving model can exceed it. Exceeding is a FAILURE (never a
 * silent truncation, ADR-0153-4): the seam answers `unavailable` /
 * `contract_invalid` and the query stays a literal keyword.
 */
export const SEARCH_QUERY_RESIDUAL_MAX = STRING_SHORT_MAX_LENGTH;

/**
 * One interpreted salary floor: annual, min-only, already normalized DOWN to
 * the currency's band step and clamped into its range (`salaryStepOf`) — the
 * condition only ever says what the band select can express.
 */
export const interpretedSalarySchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  min: z.number().int().nonnegative(),
});
export type InterpretedSalary = z.infer<typeof interpretedSalarySchema>;

export const interpretedSearchQuerySchema = z
  .strictObject({
    families: z.strictObject({
      /**
       * Occupation numbers (`occupations.id`, the `occ` URL vocabulary) — resolved via the
       * `searchOccupationsSemantic` choke, never LLM-invented.
       */
      occupations: z.array(z.uuid()).min(1).optional(),
      /**
       * Skill words as the public-job vocabulary spells them (`job_skill_terms.display`, the `skl` URL
       * vocabulary) — resolved via the `lookupJobSkillTermDisplays` choke, never LLM-invented. The facet, the
       * URL and the frame-list narrowing carry this one shape.
       */
      skills: jobSkillsFacetSchema.optional(),
      /** ISO 3166-1 country or 3166-2 region codes (catalog-validated). */
      locations: z.array(locationPreferenceSchema).min(1).optional(),
      /** Step-normalized annual floors — at most one row per currency. */
      salaries: z.array(interpretedSalarySchema).min(1).optional(),
      /** Accepted office-frequency range on the ordered 6-level scale. */
      officeFrequency: desiredOfficeFrequencySchema.optional(),
      employment: z.array(employmentTypeSchema).min(1).optional(),
    }),
    /** The words NOT consumed by the interpretation — they stay a live keyword. */
    residual: z.string().max(SEARCH_QUERY_RESIDUAL_MAX),
  })
  /**
   * At least one unambiguous-marker family. A keyword like “SRE” is a
   * vocabulary-match predicate, the occupation chip is a frame predicate —
   * different predicates, so an interpretation that holds an occupation alone
   * would DEGRADE the legacy keyword result. Occupation terms are extracted
   * only after a marker family fires. Skills are a marker family too
   * (ADR-0242): a sentence that names a word as a skill — Goが使える求人
   * ("jobs where I can use Go") — is a legitimate skills-only interpretation.
   * The distinction between a marker-phrase word (fires alone) and a bare
   * vocabulary word (read only inside a sentence another family fired) is not
   * this contract's — the seam's two extraction fields and the vocabulary
   * choke hold it.
   */
  .refine(
    (value) =>
      value.families.skills !== undefined ||
      value.families.locations !== undefined ||
      value.families.salaries !== undefined ||
      value.families.officeFrequency !== undefined ||
      value.families.employment !== undefined,
    {
      message: "an interpretation requires at least one unambiguous-marker family",
      path: ["families"],
    },
  )
  .refine(
    (value) =>
      value.families.salaries === undefined ||
      new Set(value.families.salaries.map((row) => row.currency)).size ===
        value.families.salaries.length,
    { message: "at most one salary row per currency", path: ["families", "salaries"] },
  );

/** The seam's non-null result; the seam itself answers `InterpretedSearchQuery | null`. */
export type InterpretedSearchQuery = z.infer<typeof interpretedSearchQuerySchema>;
