import { z } from "zod";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * The candidate's PRIVATE conditions (legal line: ADR-0093 assumption 8): screening
 * preferences the person writes for their own agent, one row per condition. Each row is classified ONCE at
 * save time by the compile lane (ADR-0167) into the closed vocabulary below; execution afterwards is purely
 * deterministic (`private-condition-rules.ts`) — no LLM ever runs at scan/execute/scout time. The text, its
 * classification and every rule derived from it stay on the person's side of the disclosure line: no
 * projection, no counterpart surface, no relay of terms.
 */

/**
 * Save-time classification of one condition row (ADR-0167, closed vocabulary):
 * - `auto` — faithfully compiled to a deterministic rule; the ONLY classification that executes.
 * - `protected` — touches a protected attribute (ADR-0146 category vocabulary); never a condition.
 * - `unsupported` — needs a field or capability the deterministic engine does not have yet.
 * - `subjective` — a matter-of-taste judgment no deterministic field can carry.
 * - `ambiguous` — no concrete value could be pinned; a rewrite with numbers may compile.
 */
export const PRIVATE_CONDITION_CLASSIFICATIONS = [
  "auto",
  "protected",
  "unsupported",
  "subjective",
  "ambiguous",
] as const;
export const privateConditionClassificationSchema = z.enum(PRIVATE_CONDITION_CLASSIFICATIONS);
export type PrivateConditionClassification = z.infer<typeof privateConditionClassificationSchema>;

/**
 * Residue kinds — the non-`auto` classifications, logged to `condition_compile_residues` as the promotion
 * pipeline's raw material (which unsupported concepts are most asked for). Exactly
 * `PRIVATE_CONDITION_CLASSIFICATIONS` minus `auto`; a test pins the derivation.
 */
export const PRIVATE_CONDITION_RESIDUE_KINDS = [
  "protected",
  "unsupported",
  "subjective",
  "ambiguous",
] as const;
export const privateConditionResidueKindSchema = z.enum(PRIVATE_CONDITION_RESIDUE_KINDS);
export type PrivateConditionResidueKind = z.infer<typeof privateConditionResidueKindSchema>;

/** Row ceiling per person — also the per-save classification-call ceiling (one call per new row). */
export const PRIVATE_CONDITION_ROWS_MAX = 20;

/** One condition's original text — trimmed, non-empty, short (a condition is one sentence, never an essay). */
export const privateConditionTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(STRING_SHORT_MAX_LENGTH)
  .describe(
    "One private condition exactly as the person wrote it — person-only screening input, never disclosed to any organization.",
  );

/** Concept-tag ceiling per condition row. */
export const PRIVATE_CONDITION_CONCEPT_TAGS_MAX = 6;

/**
 * One concept tag — a lowercase slug naming the concept a condition leans on (e.g. `annual-salary`,
 * `company-culture`). An OPEN set with a closed FORM: the classifier may mint new slugs, the format and
 * count ceilings bound them, and the residue log aggregates them by frequency for the promotion pipeline.
 */
export const conditionConceptTagSchema = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(40)
  .describe(
    "Lowercase slug (a-z, 0-9, hyphen-separated) naming the concept the condition leans on.",
  );

/**
 * Split one raw input into individual condition sentences: Japanese full stops (。) and newlines are
 * row separators — one row = one condition is the contract the whole lane rests on. Trims each fragment and
 * drops empties; the trailing full stop is a delimiter, not content.
 */
export function splitPrivateConditionInput(raw: string): string[] {
  return raw
    .split(/[。\n]/)
    .map((fragment) => fragment.trim())
    .filter((fragment) => fragment !== "");
}
