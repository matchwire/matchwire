import { proposeBriefRevisionPrompt } from "@matchwire/prompts";
import {
  BRIEF_REVISION_ITEMS_MAX,
  type JobBrief,
  type JobCriterion,
  type SeatedBriefRevisionItems,
  seatBriefRevisionItems,
} from "@matchwire/schema";
import { generateObject } from "ai";
import { z } from "zod";
import { modelFor } from "./model";

/**
 * Derive IDs locally and check each proposed edit with `seatBriefRevisionItems` before a
 * reviewer can approve it. Count discarded edits without logging their text. A failed
 * call returns `null` for retry. A successful call with no valid edits still reports the
 * discard count.
 */

/** Batch generation inside the daily worker — the brief-guide headroom. */
export const PROPOSE_REVISION_TIMEOUT_MS = 20_000;

/**
 * The model's output contract — flat and fully required (Anthropic's strict
 * tool grammar rejects large optional-heavy schemas): every field a bare
 * string so a hallucinated kind or ref is a value the seating drops, not a
 * parse error upstream. Empty `currentText` means "no target sentence".
 * `evidenceRefs` comes first because the model fills the fields in order:
 * choosing the grounding lines before writing the sentence keeps one
 * repeated pattern in one item instead of splitting it across single-ref items.
 * The prompt's last line keeps its own order on purpose: asking for this order
 * in the prompt text broke the text-output path that the eval scores.
 */
export const briefRevisionExtractionSchema = z.object({
  items: z
    .array(
      z.object({
        evidenceRefs: z
          .array(z.string())
          .describe("ids of at least 2 supplied evidence lines grounding this item"),
        kind: z
          .string()
          .describe('"meet_add", "decline_rephrase" or "question_add" — nothing else'),
        currentText: z
          .string()
          .describe(
            'for decline_rephrase: the EXACT existing DECLINE sentence being replaced; "" otherwise',
          ),
        proposedText: z.string().describe("the one proposed sentence, in the asked locale"),
        rationale: z.string().describe("ONE pattern-level sentence — never a person's name"),
      }),
    )
    .max(BRIEF_REVISION_ITEMS_MAX)
    .describe("the proposed edits; an empty array when no pattern repeats"),
});
export type BriefRevisionExtraction = z.infer<typeof briefRevisionExtractionSchema>;

/** One evidence record as the prompt receives it — already refs-only and org-scoped by the caller. */
export interface RevisionEvidenceLine {
  id: string;
  /** Source label, e.g. `decline:requirements_unmet` or `evaluation:B`. */
  kind: string;
  /** The free-text note — UNTRUSTED data (the prompt says so). */
  note: string;
  /** ISO timestamp of the record. */
  occurredAt: string;
}

export interface ProposeBriefRevisionInput {
  brief: JobBrief;
  /** The current version's derived criteria — duplication-suppression material. */
  criteria: readonly JobCriterion[];
  /** Newest-first evidence window (ids are the only nameable refs). */
  evidence: readonly RevisionEvidenceLine[];
  /** The run locale — the proposal sentences' language. */
  locale: string;
}

export type ExtractBriefRevisionFn = (
  input: ProposeBriefRevisionInput,
) => Promise<BriefRevisionExtraction>;

/** Injectable seams for `vi.mock`-free testing. */
export interface ProposeBriefRevisionDeps {
  /** LLM seam (defaults to `modelFor("fast")` + `generateObject`). */
  extract?: ExtractBriefRevisionFn;
  /** `experimental_telemetry` passthrough for the default extract (ADR-0020). */
  telemetry?: {
    isEnabled: boolean;
    functionId?: string;
    metadata?: Record<string, string | number | boolean>;
  };
  /** Default-extract timeout; defaults to {@link PROPOSE_REVISION_TIMEOUT_MS}. */
  timeoutMs?: number;
}

const EMPTY_FIELD = "(empty)";
const NO_CRITERIA = "(none derived yet)";

/** The evidence → prompt-variable projection: one `- [kind] id (time): note` line per record. */
export function renderRevisionEvidence(evidence: readonly RevisionEvidenceLine[]): string {
  return evidence
    .map((line) => `- [${line.kind}] ${line.id} (${line.occurredAt}): ${line.note || "(no note)"}`)
    .join("\n");
}

/** The criteria → prompt-variable projection (the `renderFitCriteria` line shape). */
export function renderRevisionCriteria(criteria: readonly JobCriterion[]): string {
  if (criteria.length === 0) return NO_CRITERIA;
  return criteria
    .map((criterion) => `- [${criterion.kind}] ${criterion.id}: ${criterion.text}`)
    .join("\n");
}

const defaultExtract =
  (deps: ProposeBriefRevisionDeps): ExtractBriefRevisionFn =>
  async (input) => {
    const { object } = await generateObject({
      model: modelFor("fast"),
      schema: briefRevisionExtractionSchema,
      abortSignal: AbortSignal.timeout(deps.timeoutMs ?? PROPOSE_REVISION_TIMEOUT_MS),
      prompt: proposeBriefRevisionPrompt({
        meetCriteria: input.brief.meetCriteria ?? EMPTY_FIELD,
        declineCriteria: input.brief.declineCriteria ?? EMPTY_FIELD,
        salaryLatitude: input.brief.salaryLatitude ?? EMPTY_FIELD,
        talkingPoints: input.brief.talkingPoints ?? EMPTY_FIELD,
        criteria: renderRevisionCriteria(input.criteria),
        evidence: renderRevisionEvidence(input.evidence),
        maxItems: String(BRIEF_REVISION_ITEMS_MAX),
        locale: input.locale,
      }),
      ...(deps.telemetry !== undefined && { experimental_telemetry: deps.telemetry }),
    });
    return object;
  };

/**
 * Propose one job's brief revision, or `null` on the LLM failure band. The
 * returned seating carries only items that parse and compose cleanly by
 * construction; the CALLER decides that zero items means storing nothing
 * (`judgeJobFit`'s division of labor — the seam seats, the scan persists).
 */
export async function proposeBriefRevision(
  input: ProposeBriefRevisionInput,
  deps: ProposeBriefRevisionDeps = {},
): Promise<SeatedBriefRevisionItems | null> {
  if (input.evidence.length === 0) return null;
  try {
    const extract = deps.extract ?? defaultExtract(deps);
    const { items } = await extract(input);
    return seatBriefRevisionItems(items, {
      brief: input.brief,
      evidenceIds: input.evidence.map((line) => line.id),
    });
  } catch {
    return null;
  }
}
