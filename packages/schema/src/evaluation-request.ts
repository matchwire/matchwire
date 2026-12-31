import { isoDatetimeSchema } from "./iso-datetime";
import { z } from "zod";
import { writtenBy } from "./text-author";
import { workEntrySchema } from "./candidate";
import { EVALUATION_COMMENT_MAX_LENGTH, evaluationGradeSchema } from "./evaluation";
import {
  EVALUATION_ASPECT_MAX_LENGTH,
  EVALUATION_ASPECT_OPTION_MAX_LENGTH,
  EVALUATION_ASPECT_OPTIONS_MAX,
  EVALUATION_ASPECTS_MAX,
} from "./evaluation-form";
import { disclosedMaterialSchema, MATERIAL_REQUEST_STATUSES } from "./material-request";

/**
 * Evaluation-request vocabulary: a requester asks a staff member to evaluate a candidate set on one seat — a
 * job, or the agreed terms — the BizReach assist-mode request workflow built on the evaluation choke points. The request is MUTABLE,
 * ERASABLE working state; its `status` is a DERIVED value (never a column): `canceled_at` + the items' current
 * evaluation state fold into {@link resolveEvaluationRequestStatus}. Only an evaluation saved on the request
 * item counts; the organization-level grade never completes a request.
 */

/** Max candidates per evaluation request. */
export const EVALUATION_REQUEST_ITEMS_MAX = 100;

/**
 * How a request came to exist: `manual` = a staff member filed it (the
 * requester is a person); `interview` = the post-interview workflow filed it
 * for an interviewer when a confirmed interview passed (no requester — nobody's
 * name is invented, and `interviewSlotId` names the interview instead).
 */
export const EVALUATION_REQUEST_ORIGINS = ["manual", "interview"] as const;
export type EvaluationRequestOrigin = (typeof EVALUATION_REQUEST_ORIGINS)[number];
export const evaluationRequestOriginSchema = z
  .enum(EVALUATION_REQUEST_ORIGINS)
  .describe(
    "How the request was filed: manual (a staff member) | interview (the post-interview workflow).",
  );

/** Max length of one text-typed answer — the comment's own cap. */
export const EVALUATION_TEXT_ANSWER_MAX_LENGTH = 300;

const aspectSnapshotSchema = writtenBy(
  "company",
  z.string().trim().min(1).max(EVALUATION_ASPECT_MAX_LENGTH),
).describe("The aspect text as it read when the evaluation was saved (a snapshot).");

const choiceAnswerSchema = writtenBy(
  "company",
  z.string().min(1).max(EVALUATION_ASPECT_OPTION_MAX_LENGTH),
).describe("The selected option's text, exactly as the form spells it.");

const multiAnswerSchema = z
  .array(writtenBy("company", z.string().min(1).max(EVALUATION_ASPECT_OPTION_MAX_LENGTH)))
  .min(1)
  .max(EVALUATION_ASPECT_OPTIONS_MAX)
  .superRefine((options, ctx) => {
    const seen = new Set<string>();
    options.forEach((option, index) => {
      if (seen.has(option)) {
        ctx.addIssue({ code: "custom", message: "duplicate option", path: [index] });
      }
      seen.add(option);
    });
  })
  .describe("The selected options' texts, distinct, exactly as the form spells them.");

const textAnswerSchema = writtenBy(
  "company",
  z.string().trim().min(1).max(EVALUATION_TEXT_ANSWER_MAX_LENGTH),
).describe("The free-text answer, trimmed, non-empty, ≤ 300 chars.");

/**
 * One SAVED aspect answer: the aspect text snapshot, its type, and the
 * answer in that type's shape. An UNANSWERED aspect has no entry at all —
 * an empty string or empty array never saves, so "answered" and "blank"
 * can never blur (readers draw the blank from the form definition's side).
 */
export const evaluationAspectAnswerSchema = z
  .discriminatedUnion("type", [
    z.strictObject({
      aspect: aspectSnapshotSchema,
      type: z.literal("choice"),
      answer: choiceAnswerSchema,
    }),
    z.strictObject({
      aspect: aspectSnapshotSchema,
      type: z.literal("multi"),
      answer: multiAnswerSchema,
    }),
    z.strictObject({
      aspect: aspectSnapshotSchema,
      type: z.literal("text"),
      answer: textAnswerSchema,
    }),
  ])
  .describe(
    "One saved aspect answer — the aspect text snapshot, its type, and the typed answer. " +
      "Unanswered aspects have no entry.",
  );
export type EvaluationAspectAnswer = z.infer<typeof evaluationAspectAnswerSchema>;

/**
 * One aspect answer as a SAVE INPUT (the wire shape): the type tag and the
 * answer. The saved row's aspect text is always the server's own reading of
 * the form's current lane, so a forged or reworded question can never reach
 * the row; the names a sender answered ride beside the answers only as the
 * key that finds each answer's aspect ({@link evaluationAspectLabelsSchema}).
 * `null` = unanswered.
 */
export const evaluationAspectAnswerInputSchema = z
  .discriminatedUnion("type", [
    z.strictObject({ type: z.literal("choice"), answer: choiceAnswerSchema }),
    z.strictObject({ type: z.literal("multi"), answer: multiAnswerSchema }),
    z.strictObject({ type: z.literal("text"), answer: textAnswerSchema }),
  ])
  .nullable()
  .describe(
    "One answer input in form order — the type tag and the answer, or null for unanswered. " +
      "The saved aspect text is the server's own reading of the form.",
  );
export type EvaluationAspectAnswerInput = z.infer<typeof evaluationAspectAnswerInputSchema>;

/**
 * The aspects a sender answered, by name, in the order of its answers — the
 * key that holds an answer to its aspect when the form moved after the
 * sender read it. A name is only a key: the saved row carries the server's
 * own reading of the aspect, never this text. Distinct, ≤ 10, each ≤ 60
 * chars — the form's own bounds.
 */
export const evaluationAspectLabelsSchema = z
  .array(z.string().min(1).max(EVALUATION_ASPECT_MAX_LENGTH))
  .max(EVALUATION_ASPECTS_MAX)
  .refine((labels) => new Set(labels).size === labels.length, { message: "duplicate aspect label" })
  .describe(
    "The names of the aspects answered, in the order of the answers — distinct, ≤ 10, each ≤ 60 chars.",
  );

/** Names ride beside answers only when no answer is left without one. */
export function aspectAnswersFitLabels(input: {
  aspectAnswers: readonly unknown[];
  aspectLabels?: readonly string[] | undefined;
}): boolean {
  return (
    input.aspectLabels === undefined || input.aspectAnswers.length <= input.aspectLabels.length
  );
}

/** What {@link aspectAnswersFitLabels} refuses, said to the caller. */
export const ASPECT_ANSWERS_FIT_LABELS_ISSUE = {
  message: "more answers than aspect labels",
  path: ["aspectAnswers"],
};

/** Answers with the optional names they answer. */
export const namedAspectAnswersSchema = z
  .object({
    aspectAnswers: z.array(evaluationAspectAnswerInputSchema),
    aspectLabels: evaluationAspectLabelsSchema.optional(),
  })
  .refine(aspectAnswersFitLabels, ASPECT_ANSWERS_FIT_LABELS_ISSUE);

/**
 * THE per-item evaluation: what ONE evaluator saved for ONE candidate on ONE
 * request — the overall grade, the seat's aspects as graded (a job's form;
 * the agreed terms declare none), and the comment. It lives on the request
 * item (the request's seat × evaluator × candidate), never on the
 * organization-level row, so a second interviewer never sees the first's
 * grade. `evaluatedAt` is stamped on the first save and survives re-saves.
 */
export const evaluationRequestItemEvaluationSchema = z
  .strictObject({
    grade: evaluationGradeSchema.nullable().describe("The overall grade (S | A | B), or null."),
    aspectAnswers: z
      .array(evaluationAspectAnswerSchema)
      .describe(
        "The aspects as ANSWERED at save time, in the form's order then — " +
          "unanswered aspects have no entry.",
      ),
    note: writtenBy("company", z.string().max(EVALUATION_COMMENT_MAX_LENGTH)).describe(
      "The comment — the reason behind the judgement, read by whoever asked. ≤ 300 chars.",
    ),
    evaluatedAt: isoDatetimeSchema().describe(
      "When the evaluation was first saved (ISO 8601, UTC).",
    ),
  })
  .describe("One evaluator's saved evaluation of one candidate on one request.");
export type EvaluationRequestItemEvaluation = z.infer<typeof evaluationRequestItemEvaluationSchema>;

/**
 * The derived request statuses: `canceled` (canceled_at stamped) beats
 * `completed` (every item carries a saved evaluation) beats `open`. Additive-only vocabulary — but NOT stored (derived at read
 * time), so extending it is a pure-function change.
 */
export const EVALUATION_REQUEST_STATUSES = ["open", "completed", "canceled"] as const;
export type EvaluationRequestStatus = (typeof EVALUATION_REQUEST_STATUSES)[number];
/** Validates a derived status — never a PG enum (there is no column). */
export const evaluationRequestStatusSchema = z
  .enum(EVALUATION_REQUEST_STATUSES)
  .describe("Current evaluation request status: open, completed or canceled.");

/**
 * One requested candidate with the evaluator's saved evaluation — `evaluated`
 * is `evaluatedAt IS NOT NULL` on the item itself (the request path owns its
 * own evaluation; the organization-level quick grade never completes a
 * request). Describe strings must remain context-free because they flow
 * verbatim onto the MCP tool surface.
 */
export const evaluationRequestItemSchema = z
  .strictObject({
    personId: z
      .uuid()
      .describe("Candidate ID for this request. Use it to read or save this evaluation."),
    evaluated: z
      .boolean()
      .describe(
        "Whether the evaluator has saved an evaluation for this candidate on this request.",
      ),
    evaluation: evaluationRequestItemEvaluationSchema
      .nullable()
      .describe("The saved evaluation, or null while the evaluator has not saved one."),
  })
  .describe(
    "One evaluation-request item: the candidate, the evaluated flag, and the saved evaluation.",
  );
export type EvaluationRequestItem = z.infer<typeof evaluationRequestItemSchema>;

/**
 * The request's seat: the job the interview was about, or the agreed terms
 * (ADR-0229) — exactly one is set. Shared verbatim by the request contract
 * and the list-page row (which re-declares its columns rather than spreading
 * this shape), and ticket-free: both flow onto the MCP tool surface.
 */
const seatJobIdSchema = z
  .uuid()
  .nullable()
  .describe("Job ID for this evaluation, null for interviews on agreed terms.");
const seatAgreementIdSchema = z
  .uuid()
  .nullable()
  .describe(
    "Agreement ID for an interview on agreed terms. Such requests have no job or evaluation criteria.",
  );

/**
 * THE request contract: one evaluation request as surfaced by
 * the `@matchwire/db` choke points and rendered by the web UI. Strict —
 * unknown keys refuse. `status` is derived, never a column. The seat
 * (`jobId` / `agreementId`) is exactly one of the two: the db record's parse
 * and the table's constraint hold the rule, the contract carries the pair.
 */
export const evaluationRequestSchema = z
  .strictObject({
    id: z.uuid().describe("Request ID for reading or answering this evaluation request."),
    jobId: seatJobIdSchema,
    agreementId: seatAgreementIdSchema,
    requesterPersonId: z
      .uuid()
      .nullable()
      .describe("ID of the staff member who asked, null for a request created automatically."),
    evaluatorPersonId: z.uuid().describe("ID of the evaluator asked to review the candidates."),
    origin: evaluationRequestOriginSchema,
    interviewSlotId: z
      .uuid()
      .nullable()
      .describe("Interview slot ID that prompted the evaluation request, otherwise null."),
    status: evaluationRequestStatusSchema,
    createdAt: isoDatetimeSchema().describe("When the request was filed (ISO 8601, UTC)."),
    canceledAt: isoDatetimeSchema()
      .nullable()
      .describe("When the request was canceled, or null while it stands."),
    items: z
      .array(evaluationRequestItemSchema)
      .max(EVALUATION_REQUEST_ITEMS_MAX)
      .describe("The requested candidates with their derived evaluated flags."),
  })
  .describe(
    "One evaluation request: requester → evaluator × candidate set × the request's seat (a " +
      "job, or the agreed terms), with the derived status folded from canceled_at + the " +
      "items' current evaluation state.",
  );
export type EvaluationRequest = z.infer<typeof evaluationRequestSchema>;

/**
 * `requestEvaluation`'s input contract: 1..100 candidate ids —
 * duplicates dedupe SILENTLY (order-preserving) after the raw-count gate, so
 * 101 raw ids refuse even when they dedupe under the cap.
 */
export const requestEvaluationInputSchema = z
  .strictObject({
    jobId: z.uuid().describe("The job the evaluation is against."),
    requesterPersonId: z.uuid().describe("The requesting staff member (persons.id)."),
    evaluatorPersonId: z.uuid().describe("ID of the evaluator asked to review the candidates."),
    personIds: z
      .array(z.uuid())
      .min(1)
      .max(EVALUATION_REQUEST_ITEMS_MAX)
      .transform((ids) => [...new Set(ids)])
      .describe("IDs of 1 to 100 candidates to evaluate. Repeated IDs count once."),
  })
  .describe("The requestEvaluation input: job × evaluator × 1..100 deduped candidates.");
export type RequestEvaluationInput = z.input<typeof requestEvaluationInputSchema>;

/**
 * One evaluation-request LIST-page row: the boundary mirror of
 * the `@matchwire/db` `EvaluationRequestPageEntry` seam shape — the request
 * columns plus the derived status and progress COUNTS (never the per-item
 * flags; the detail read carries those). Computed on demand and never stored
 * — no companion `*_VERSION` constant. The describe strings stay ticket-free:
 * they flow verbatim onto the MCP tool surface.
 */
export const evaluationRequestPageEntrySchema = z
  .strictObject({
    id: z.uuid().describe("Request ID for reading or answering this evaluation request."),
    jobId: seatJobIdSchema,
    agreementId: seatAgreementIdSchema,
    requesterPersonId: z
      .uuid()
      .nullable()
      .describe("ID of the staff member who asked, null for a request created automatically."),
    evaluatorPersonId: z.uuid().describe("ID of the evaluator asked to review the candidates."),
    origin: evaluationRequestOriginSchema,
    interviewSlotId: z
      .uuid()
      .nullable()
      .describe("Interview slot ID that prompted the evaluation request, otherwise null."),
    status: evaluationRequestStatusSchema,
    createdAt: isoDatetimeSchema().describe("When the request was filed (ISO 8601, UTC)."),
    canceledAt: isoDatetimeSchema()
      .nullable()
      .describe("When the request was canceled, or null while it stands."),
    itemCount: z.number().int().nonnegative().describe("How many candidates were requested."),
    evaluatedCount: z
      .number()
      .int()
      .nonnegative()
      .describe("Of those, how many the evaluator has saved an evaluation for on this request."),
  })
  .describe(
    "An evaluation request with its status and progress. Open the request for individual evaluations.",
  );
export type EvaluationRequestPageEntryOutput = z.infer<typeof evaluationRequestPageEntrySchema>;

/**
 * One saved item evaluation of ONE person, read across the organization's
 * live requests — the boundary mirror of the `@matchwire/db`
 * `PersonItemEvaluation` seam shape (`listItemEvaluationsForPerson`): the
 * request facts the candidate room names beside the evaluation (request, its
 * seat — a job or the agreed terms —, evaluator, origin, interview) plus the
 * evaluation itself. Ids only — names and titles are other reads' facts.
 * `evaluatedAt` is the item's first-save instant and the newest-first sort
 * key; the ISO mirror of the seam's `Date`. Strict — unknown keys refuse.
 */
export const personItemEvaluationSchema = z
  .strictObject({
    requestId: z.uuid().describe("Request ID for this saved evaluation."),
    jobId: z
      .uuid()
      .nullable()
      .describe("Job ID for this request, null for interviews on agreed terms."),
    agreementId: z
      .uuid()
      .nullable()
      .describe("Agreement ID for this interview, null if it concerned a job."),
    evaluatorPersonId: z.uuid().describe("ID of the staff member who saved the evaluation."),
    origin: evaluationRequestOriginSchema,
    interviewSlotId: z
      .uuid()
      .nullable()
      .describe(
        "Interview slot ID for an evaluation requested after an interview, otherwise null.",
      ),
    evaluatedAt: isoDatetimeSchema().describe(
      "When the evaluation was first saved (ISO 8601, UTC) — the newest-first sort key.",
    ),
    evaluation: evaluationRequestItemEvaluationSchema,
  })
  .describe(
    "The evaluation saved for one candidate, with the request, evaluator, origin, interview and job or agreed terms.",
  );

/**
 * Fold ONE request's derived status — pure, shared by the
 * `@matchwire/db` reads of one request and of a page. `canceled` beats `completed` beats `open`; a
 * request is `completed` only when it HAS items and every item carries a
 * saved evaluation (`evaluated_at IS NOT NULL` — the item's own fact, which
 * the SQL transcriptions in the queue and the open-request read spell the
 * same way).
 */
export function resolveEvaluationRequestStatus(input: {
  canceledAt: Date | string | null;
  items: readonly { evaluated: boolean }[];
}): EvaluationRequestStatus {
  if (input.canceledAt !== null) return "canceled";
  if (input.items.length > 0 && input.items.every((item) => item.evaluated)) {
    return "completed";
  }
  return "open";
}

/** Whether a viewer's résumé ask from an evaluation request would be filed now. */
export const EVALUATION_RESUME_ASKS = ["available", "not_you", "not_now"] as const;
export type EvaluationResumeAsk = (typeof EVALUATION_RESUME_ASKS)[number];

/**
 * One requested candidate as the evaluation page shows them to whoever sees
 * the request: the boundary mirror of the `@matchwire/db`
 * `EvaluationRequestCandidate` read. Strict — the absence of the desired
 * terms, the stated motivation, the organization's own grade and any other
 * evaluator's answer is the shape itself, never a masked value.
 */
const evaluationRequestCandidateObject = z
  .strictObject({
    // unbounded-string: read mirror of stored columns — the profile write boundary owns the ceilings.
    name: z
      .string()
      .describe(
        "The candidate's name, or the anonymous handle while the candidate has not opened " +
          "their name to the organization.",
      ),
    // unbounded-string: read mirror of a stored column — the profile write boundary owns the ceiling.
    summary: z
      .string()
      .nullable()
      .describe(
        "The candidate's own summary; null while the name is not open, and when none is stated.",
      ),
    skills: z
      .array(
        z.strictObject({
          // unbounded-string: read mirror of a stored column — the profile write boundary owns the ceiling.
          name: z.string().describe("The skill, verbatim as the candidate stated it."),
          proficiencyLevel: z
            .number()
            .int()
            .min(1)
            .max(7)
            .optional()
            .describe("The candidate's own 1-7 level for the skill; absent when none was chosen."),
        }),
      )
      .describe("Every skill on the profile, in the profile's order."),
    work: z.array(workEntrySchema).describe("The whole work history, in the profile's order."),
    materials: z
      .array(disclosedMaterialSchema)
      .describe(
        "The documents the candidate has shared with the company, with ID, format, label and registration time. Open files on the evaluation page.",
      ),
    resumeRequest: z
      .strictObject({
        state: z
          .enum(["none", ...MATERIAL_REQUEST_STATUSES])
          .describe(
            "The newest résumé ask between the request's job and this candidate: none | open | " +
              "fulfilled | declined.",
          ),
        requestedAt: isoDatetimeSchema()
          .nullable()
          .describe("When that ask was filed (ISO 8601, UTC); null when there is none."),
      })
      .describe("Whether a résumé has been asked for, so the same ask is not filed twice."),
    resumeAsk: z
      .enum(EVALUATION_RESUME_ASKS)
      .describe(
        "Whether a résumé ask from this request would be filed for you now (the tool " +
          "request_evaluation_resume also needs the job published): available — you can ask; " +
          "not_you — you neither see the job as a staff member nor are the evaluator the " +
          "request asks, and the request's requester can ask; not_now — nobody asks from here: " +
          "an ask already exists, a material is already open, the candidate has no selection " +
          "record on the job, the request is on the agreed terms, or neither you nor the " +
          "requester can ask.",
      ),
    // unbounded-string: read mirror of a stored column — the decision write boundary owns the ceiling.
    handoff: writtenBy("company", z.string())
      .nullable()
      .describe(
        "The document screening's note for the interviewer (what to confirm in the interview); " +
          "null on a request no interview filed, on the agreed terms, and when none was recorded.",
      ),
  })
  .describe(
    "Evaluation details for one requested candidate, including the documents shared with the company.",
  );

/** What an evaluator reads of the candidate, declared as the candidate's text. */
export const evaluationRequestCandidateSchema = writtenBy(
  "candidate",
  evaluationRequestCandidateObject,
);
