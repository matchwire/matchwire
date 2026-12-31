import { z } from "zod";
import { writtenBy } from "./text-author";

/**
 * Preserve array order so the designer controls how questions appear. Keep document
 * review and interview questions separate. Each answer surface must enforce required
 * questions according to their type.
 */

/** The two lanes, in display order: document review then interview. */
export const EVALUATION_ASPECT_STAGES = ["doc", "interview"] as const;
export type EvaluationAspectStage = (typeof EVALUATION_ASPECT_STAGES)[number];
export const evaluationAspectStageSchema = z
  .enum(EVALUATION_ASPECT_STAGES)
  .describe("The stage for this aspect is doc (document screening) or interview.");

export const EVALUATION_ASPECT_TYPES = ["choice", "multi", "text"] as const;
export type EvaluationAspectType = (typeof EVALUATION_ASPECT_TYPES)[number];

/** Max aspects per LANE. */
export const EVALUATION_ASPECTS_MAX = 10;
/** Max length of one aspect's label (the question). */
export const EVALUATION_ASPECT_MAX_LENGTH = 60;
/** Max length of one option of a choice/multi aspect. */
export const EVALUATION_ASPECT_OPTION_MAX_LENGTH = 30;
/** A choice/multi aspect carries at least this many options. */
export const EVALUATION_ASPECT_OPTIONS_MIN = 2;
/** A choice/multi aspect carries at most this many options. */
export const EVALUATION_ASPECT_OPTIONS_MAX = 5;

const aspectLabelSchema = writtenBy(
  "company",
  z.string().trim().min(1).max(EVALUATION_ASPECT_MAX_LENGTH),
).describe("The question the aspect asks.");

const aspectOptionsSchema = z
  .array(writtenBy("company", z.string().trim().min(1).max(EVALUATION_ASPECT_OPTION_MAX_LENGTH)))
  .min(EVALUATION_ASPECT_OPTIONS_MIN)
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
  .describe("The options the designer wrote, in display order — distinct, 2–5, each ≤ 30 chars.");

const aspectCommon = {
  label: aspectLabelSchema,
  /** Whether an answer surface must refuse this aspect unanswered. */
  required: z.boolean(),
};

/**
 * One aspect. Strict per arm — `text` has no `options` KEY at all (an
 * options-bearing text aspect refuses as an unknown key), and choice/multi
 * cannot omit theirs.
 */
export const jobEvalAspectSchema = z
  .discriminatedUnion("type", [
    z.strictObject({ type: z.literal("choice"), ...aspectCommon, options: aspectOptionsSchema }),
    z.strictObject({ type: z.literal("multi"), ...aspectCommon, options: aspectOptionsSchema }),
    z.strictObject({ type: z.literal("text"), ...aspectCommon }),
  ])
  .describe(
    "One evaluation aspect: choice (pick one option) | multi (all that apply) | text (free text).",
  );
export type JobEvalAspect = z.infer<typeof jobEvalAspectSchema>;

const laneSchema = z
  .array(jobEvalAspectSchema)
  .max(EVALUATION_ASPECTS_MAX)
  .superRefine((aspects, ctx) => {
    const seen = new Set<string>();
    aspects.forEach((aspect, index) => {
      if (seen.has(aspect.label)) {
        ctx.addIssue({ code: "custom", message: "duplicate aspect", path: [index, "label"] });
      }
      seen.add(aspect.label);
    });
  });

/**
 * THE per-job evaluation form: one ordered lane of distinct-label aspects per
 * stage. Distinctness is PER LANE — the same question at both stages is
 * legitimate. Strict — unknown keys refuse.
 */
export const jobEvaluationFormSchema = z
  .strictObject({
    doc: laneSchema.describe(
      "Document screening aspects in display order — distinct labels, ≤ 10.",
    ),
    interview: laneSchema.describe("Interview aspects in display order — distinct labels, ≤ 10."),
  })
  .describe("The per-job evaluation form: the aspects of each lane, in display order.");
export type JobEvaluationForm = z.infer<typeof jobEvaluationFormSchema>;
