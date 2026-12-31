import { z } from "zod";
import { writtenBy } from "./text-author";
import { isoDatetimeSchema } from "./iso-datetime";

/**
 * An organization keeps a nullable grade and a short note per candidate.
 * Use a talent pool for shortlists. Add new text values only and validate
 * them here (ADR-0091). A grade change creates no event. The note is erasable.
 */

/**
 * The grade rungs, descending by desire to meet: S (strongly want to meet), A (want to meet), B (depending on
 * conditions). Deliberately NO C/decline rung: rejection semantics stay with the pair-scoped
 * `declined` verb (ADR-0084). Additive-only.
 */
export const EVALUATION_GRADES = ["S", "A", "B"] as const;
export type EvaluationGrade = (typeof EVALUATION_GRADES)[number];
/** Validates a grade at the choke points — the only validator, no PG enum. */
export const evaluationGradeSchema = z
  .enum(EVALUATION_GRADES)
  .describe(
    "Candidate evaluation grade: S | A | B (S = most want to meet). No C grade — declined owns rejection.",
  );

/**
 * Max STORED length of the comment (`note`) — the READ contract's ceiling.
 * Kept at 2000 deliberately: legacy memos and labels folded into notes may
 * exceed the write limit below, and they must keep parsing.
 */
export const EVALUATION_NOTE_MAX_LENGTH = 2000;
/**
 * Max length of a CHANGED comment on write (300): applied by the save seam
 * ONLY when the incoming `note` differs from
 * the stored value — resending a legacy long memo unchanged never blocks a
 * grade edit. Never applied to reads.
 */
export const EVALUATION_COMMENT_MAX_LENGTH = 300;

/**
 * THE working-state shape: one organization-level evaluation per candidate — grade + short note — shared verbatim by the
 * web loaders and the MCP output contract. Strict — unknown keys refuse.
 */
export const candidateEvaluationSchema = z
  .strictObject({
    grade: evaluationGradeSchema
      .nullable()
      .describe("The grade (S | A | B), or null when ungraded."),
    note: writtenBy("company", z.string().max(EVALUATION_NOTE_MAX_LENGTH)).describe(
      "The company's private note, separate from any evaluation request. The company can erase it. New or changed notes can have up to 300 characters. An unchanged note can have up to 2,000.",
    ),
    updatedAt: isoDatetimeSchema().describe("When the evaluation last changed (ISO 8601, UTC)."),
  })
  .describe(
    "One organization-level candidate evaluation: grade (S/A/B, nullable) + the one-line note + updatedAt.",
  );

export type CandidateEvaluation = z.infer<typeof candidateEvaluationSchema>;
