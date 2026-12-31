import { z } from "zod";
import {
  ASPECT_ANSWERS_FIT_LABELS_ISSUE,
  aspectAnswersFitLabels,
  evaluationAspectAnswerInputSchema,
  evaluationAspectLabelsSchema,
} from "./evaluation-request";

/**
 * Capture aspect answers as they appeared at decision time. Later edits to the form must
 * not rewrite the record. Leave blank decisions out of this ledger because transitions
 * and slot verdicts already record the decision itself.
 */

/** Free-text note ceiling — same engineering bound as `MATCH_DECLINE_NOTE_MAX_LENGTH`, never surfaced as a "limit" in UI copy. */
export const CANDIDACY_DECISION_NOTE_MAX_LENGTH = 500;

const decisionNoteSchema = z
  .string()
  .trim()
  .min(1)
  .max(CANDIDACY_DECISION_NOTE_MAX_LENGTH)
  .describe("One recorded note, trimmed, non-empty, ≤ 500 chars.");

/**
 * The document-stage decision's recording input (the wire shape): answers in
 * the order the sender read the job's doc-lane aspects (`null` = unanswered),
 * the names of those aspects in the same order, and the two optional notes.
 * With the names, each answer is held to the aspect of that name; without
 * them, to the aspect at its index. The recorded aspect text is always the
 * server's own reading. Rides `transitionCandidacy` beside the verdict
 * itself, so record and decision commit or roll back together.
 */
export const docDecisionInputSchema = z
  .strictObject({
    aspectAnswers: z.array(evaluationAspectAnswerInputSchema),
    aspectLabels: evaluationAspectLabelsSchema.optional(),
    decidingNote: decisionNoteSchema.optional(),
    handoffNote: decisionNoteSchema.optional(),
  })
  .refine(aspectAnswersFitLabels, ASPECT_ANSWERS_FIT_LABELS_ISSUE)
  .describe(
    "The doc-stage recording input — answer inputs, the names of the aspects they answer, and the two optional notes.",
  );
export type DocDecisionInput = z.infer<typeof docDecisionInputSchema>;

/**
 * The post-interview decision's recording input: the one optional
 * note on what decided the outcome. The interview stage carries NO aspect answers — the answers'
 * originals live in the evaluation items (per-evaluator snapshots), never
 * copied into the ledger — and no handoff (after a pass, selection continues off-platform). Rides
 * `recordInterviewVerdict` beside the verdict itself, so record and decision
 * commit or roll back together.
 */
export const interviewDecisionInputSchema = z
  .strictObject({
    decidingNote: decisionNoteSchema.optional(),
  })
  .describe("Interview decision input accepts one optional note on the deciding factor.");
export type InterviewDecisionInput = z.infer<typeof interviewDecisionInputSchema>;
