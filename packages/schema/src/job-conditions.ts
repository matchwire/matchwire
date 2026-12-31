import { z } from "zod";
import { privateConditionClassificationSchema } from "./private-conditions";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * The organization's JOB conditions (product canon §2 — the hiring team registers its conditions
 * in the same form as the candidate's private conditions): one row per condition, written by the staff
 * for ONE posting, classified ONCE at save time by the compile lane (ADR-0167) into the closed vocabulary
 * the candidate side already uses, and executed afterwards by deterministic rules only
 * (`job-condition-rules.ts`). The row is the organization's own screening input: it lives outside
 * `jobs.posting`, reaches no candidate-facing surface, no chunk and no public projection, and the LLM that
 * translates it reads the staff's own sentence — never a candidate.
 *
 * The row shape is the candidate side's on purpose: the same classification vocabulary (imported, not
 * copied), the same text ceiling, the same `auto ⇔ rule` gate. What differs is the effect (an
 * organization's rule only rejects, so it names no effect) and what a predicate is read against (the
 * candidate's registered preferences instead of a posting).
 */

/** Row ceiling per job — also the per-save classification-call ceiling (one call per new row). */
export const JOB_CONDITION_ROWS_MAX = 20;

/**
 * The classification vocabulary — the candidate side's, by identity (a test pins the identity): `auto`
 * executes, and every other value is a row the staff can read but the engine never runs. Unlike the
 * candidate side, a `protected` row is never saved (the choke refuses the save, ADR-0146 posture).
 */
export const jobConditionClassificationSchema = privateConditionClassificationSchema;
export type JobConditionClassification = z.infer<typeof jobConditionClassificationSchema>;

/** One condition's original text — trimmed, non-empty, short (one sentence, never an essay). */
export const jobConditionTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(STRING_SHORT_MAX_LENGTH)
  .describe(
    "One job condition exactly as the staff wrote it — organization-only screening input, never shown to any candidate.",
  );
