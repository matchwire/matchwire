import { deriveJobCriteriaPrompt } from "@matchwire/prompts";
import {
  JOB_CRITERIA_MAX,
  JOB_CRITERION_KINDS,
  JOB_CRITERION_TEXT_MAX,
  type JobBriefCriteriaPayload,
  jobBriefCriteriaPayloadSchema,
  type JobCriterion,
} from "@matchwire/schema";
import { generateObject } from "ai";
import { z } from "zod";
import { modelFor } from "./model";

/**
 * Use only the two fields the caller supplies. Assign stable IDs here so that retries do
 * not let the model rename criteria. Count discarded items without logging their text.
 * Return `null` for failed or empty results so the caller can retry the brief.
 */

/** Batch generation inside the nightly worker. */
export const DERIVE_CRITERIA_TIMEOUT_MS = 12_000;

/**
 * The model's output contract, kept small and fully required — Anthropic's
 * strict tool grammar rejects large optional-heavy schemas.
 */
export const criteriaExtractionSchema = z.object({
  criteria: z
    .array(
      z.object({
        kind: z
          .enum(JOB_CRITERION_KINDS)
          .describe("meet = from the MEET field, decline = from the DECLINE field"),
        text: z.string().describe("one self-contained criterion sentence, in the asked locale"),
      }),
    )
    .max(JOB_CRITERIA_MAX)
    .describe(
      "the derived criteria; an empty array when the fields state no checkable requirement",
    ),
});
export type CriteriaExtraction = z.infer<typeof criteriaExtractionSchema>;

export interface DeriveJobCriteriaInput {
  meetCriteria: string | null;
  declineCriteria: string | null;
  /** The run locale — the criteria sentences' language. */
  locale: string;
}

export type ExtractCriteriaFn = (input: DeriveJobCriteriaInput) => Promise<CriteriaExtraction>;

/** Injectable seams for `vi.mock`-free testing. */
export interface DeriveJobCriteriaDeps {
  /** LLM seam (defaults to `modelFor("fast")` + `generateObject`). */
  extract?: ExtractCriteriaFn;
  /** `experimental_telemetry` passthrough for the default extract (ADR-0020). */
  telemetry?: {
    isEnabled: boolean;
    functionId?: string;
    metadata?: Record<string, string | number | boolean>;
  };
  /** Default-extract timeout; defaults to {@link DERIVE_CRITERIA_TIMEOUT_MS}. */
  timeoutMs?: number;
}

const EMPTY_FIELD = "(empty)";

const defaultExtract =
  (deps: DeriveJobCriteriaDeps): ExtractCriteriaFn =>
  async (input) => {
    const { object } = await generateObject({
      model: modelFor("fast"),
      schema: criteriaExtractionSchema,
      abortSignal: AbortSignal.timeout(deps.timeoutMs ?? DERIVE_CRITERIA_TIMEOUT_MS),
      prompt: deriveJobCriteriaPrompt({
        meetCriteria: input.meetCriteria ?? EMPTY_FIELD,
        declineCriteria: input.declineCriteria ?? EMPTY_FIELD,
        maxCriteria: String(JOB_CRITERIA_MAX),
        locale: input.locale,
      }),
      ...(deps.telemetry !== undefined && { experimental_telemetry: deps.telemetry }),
    });
    return object;
  };

/** One derivation: the payload to store, and a count that only the run's log reads. */
export interface DerivedJobCriteria extends JobBriefCriteriaPayload {
  /** How many sentences of the model were discarded. A count and nothing else. */
  dropped: number;
}

/**
 * Derive one brief's criteria, or `null` when nothing storable came
 * back. The `criteria` always parse (`jobBriefCriteriaPayloadSchema`)
 * — ids unique by construction, ≤{@link JOB_CRITERIA_MAX} entries,
 * every sentence within {@link JOB_CRITERION_TEXT_MAX}.
 */
export async function deriveJobCriteria(
  input: DeriveJobCriteriaInput,
  deps: DeriveJobCriteriaDeps = {},
): Promise<DerivedJobCriteria | null> {
  try {
    const extract = deps.extract ?? defaultExtract(deps);
    const { criteria } = await extract(input);
    const counters = { meet: 0, decline: 0 };
    const seated: JobCriterion[] = [];
    let dropped = 0;
    for (const candidate of criteria) {
      if (seated.length >= JOB_CRITERIA_MAX) {
        dropped += 1;
        continue;
      }
      const text = candidate.text.trim();
      if (text === "" || text.length > JOB_CRITERION_TEXT_MAX) {
        dropped += 1;
        continue;
      }
      counters[candidate.kind] += 1;
      seated.push({
        id: `${candidate.kind}-${counters[candidate.kind]}`,
        kind: candidate.kind,
        text,
      });
    }
    if (seated.length === 0) return null;
    return { ...jobBriefCriteriaPayloadSchema.parse({ criteria: seated }), dropped };
  } catch {
    return null;
  }
}
