import { judgeJobFitPrompt } from "@matchwire/prompts";
import {
  type AssessmentMaterial,
  FIT_JUDGMENT_VERDICTS,
  JOB_CRITERIA_MAX,
  type JobCriterion,
  type SeatedFitJudgments,
  seatFitJudgments,
} from "@matchwire/schema";
import { generateObject } from "ai";
import { z } from "zod";
import { modelFor } from "./model";

/**
 * Check every verdict against the supplied materials with {@link seatFitJudgments}. It
 * drops unsupported evidence and marks missing judgments unknown. A failed call must
 * return `null` so the caller can retry. Saving an all-unknown report would imply the
 * assessment ran.
 */

/** Batch generation inside the nightly worker. */
export const JUDGE_FIT_TIMEOUT_MS = 15_000;

/**
 * The model's output contract — flat and fully required (Anthropic's strict
 * tool grammar rejects large optional-heavy schemas): empty `sourceRef` +
 * `text` mean "no evidence offered" and the seating enforces what that
 * implies for the verdict.
 */
export const fitJudgmentsExtractionSchema = z.object({
  judgments: z
    .array(
      z.object({
        criterionId: z.string().describe("the exact id of the ONE criterion this verdict answers"),
        verdict: z
          .enum(FIT_JUDGMENT_VERDICTS)
          .describe(
            "supports = clear reason to meet, against = clear concern, unknown = materials do not decide",
          ),
        sourceKind: z
          .string()
          .describe('the evidence material\'s kind ("profile"), or "" when verdict is unknown'),
        sourceRef: z
          .string()
          .describe(
            'the evidence material\'s exact ref, e.g. "profile:work[0]", or "" when unknown',
          ),
        text: z
          .string()
          .describe('the one-sentence evidence in the asked locale, or "" when unknown'),
      }),
    )
    .max(JOB_CRITERIA_MAX)
    .describe("exactly one judgment per listed criterion id"),
});
export type FitJudgmentsExtraction = z.infer<typeof fitJudgmentsExtractionSchema>;

export interface JudgeJobFitInput {
  criteria: readonly JobCriterion[];
  materials: readonly AssessmentMaterial[];
  /** The run locale — the evidence sentences' language. */
  locale: string;
}

export type ExtractFitJudgmentsFn = (input: JudgeJobFitInput) => Promise<FitJudgmentsExtraction>;

/** Injectable seams for `vi.mock`-free testing. */
export interface JudgeJobFitDeps {
  /** LLM seam (defaults to `modelFor("fast")` + `generateObject`). */
  extract?: ExtractFitJudgmentsFn;
  /** `experimental_telemetry` passthrough for the default extract (ADR-0020). */
  telemetry?: {
    isEnabled: boolean;
    functionId?: string;
    metadata?: Record<string, string | number | boolean>;
  };
  /** Default-extract timeout; defaults to {@link JUDGE_FIT_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/**
 * The criteria → prompt-variable projection. One `- [kind] id: sentence`
 * line per criterion, so the ids the model is told to answer are literally
 * the ids {@link seatFitJudgments} will fill.
 */
export function renderFitCriteria(criteria: readonly JobCriterion[]): string {
  return criteria
    .map((criterion) => `- [${criterion.kind}] ${criterion.id}: ${criterion.text}`)
    .join("\n");
}

/** The materials → prompt-variable projection. */
export function renderFitMaterials(materials: readonly AssessmentMaterial[]): string {
  return materials
    .map((material) => `- [${material.kind}] ${material.ref}: ${material.text}`)
    .join("\n");
}

const defaultExtract =
  (deps: JudgeJobFitDeps): ExtractFitJudgmentsFn =>
  async (input) => {
    const { object } = await generateObject({
      model: modelFor("fast"),
      schema: fitJudgmentsExtractionSchema,
      abortSignal: AbortSignal.timeout(deps.timeoutMs ?? JUDGE_FIT_TIMEOUT_MS),
      prompt: judgeJobFitPrompt({
        criteria: renderFitCriteria(input.criteria),
        materials: renderFitMaterials(input.materials),
        locale: input.locale,
      }),
      ...(deps.telemetry !== undefined && { experimental_telemetry: deps.telemetry }),
    });
    return object;
  };

/**
 * Judge one pair: generate the per-criterion verdicts, then SEAT them. The
 * return value is already qualified — exactly one judgment per criterion,
 * every `supports`/`against` carrying seated evidence, `dropped` a count
 * with no text attached — or `null` on any failure band.
 */
export async function judgeJobFit(
  input: JudgeJobFitInput,
  deps: JudgeJobFitDeps = {},
): Promise<SeatedFitJudgments | null> {
  if (input.criteria.length === 0) return null;
  try {
    const extract = deps.extract ?? defaultExtract(deps);
    const { judgments } = await extract(input);
    return seatFitJudgments(judgments, input.criteria, input.materials);
  } catch {
    return null;
  }
}
