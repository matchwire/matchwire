import { draftInterestNotePrompt } from "@matchwire/prompts";
import { type CandidateProfile, INTEREST_NOTE_MAX_LENGTH } from "@matchwire/schema";
import { generateText } from "ai";
import { carriesContactDetail } from "./contact-detail-guard";
import { POSTING_EXCERPT_MAX_LENGTH, summarizeProfileForDraft } from "./draft-projection";
import { modelFor } from "./model";

/**
 * Interest-note draft seam (ADR-0235 §4, D-087): matchwire's draft of the short note the person sends a
 * company when expressing interest, from a typed (job, profile) projection and the person's instruction in force for
 * the moment — or `null`, "no draft, the box opens empty" (the honest degrade; the card's box keeps whatever
 * the person typed and nothing is sent). EVERY failure band maps to `null`: LLM timeout / error, empty output,
 * an over-limit runaway, a draft that carries a mail address or a phone number (product canon §6 — an
 * instruction that asks for one still gets none). Nothing here throws to the caller, and nothing here
 * persists. The preparation job and the interactive rewrite both call `setMatchCardDraft`.
 *
 * The seam does not know the moment: the caller resolves the instruction (`getEffectiveDraftingInstructions`)
 * and hands the text in, so the two tones are the instruction's difference, never two seams
 * (the `interpretSearchQuery` posture: DB-free, `modelFor("fast")`, the projection is the whole input).
 */

/** Allow time for a three-sentence note when the person requests a rewrite. */
export const DRAFT_INTEREST_NOTE_TIMEOUT_MS = 8_000;

/**
 * The draft's own bound is the note column's (`interests.note`, `INTEREST_NOTE_MAX_LENGTH`): a draft the
 * person could not send as it is is a runaway, and the honest answer is no draft.
 */
export const DRAFT_INTEREST_NOTE_MAX_LENGTH = INTEREST_NOTE_MAX_LENGTH;

/** The typed projection the seam reads — nothing else. */
export interface DraftInterestNoteInput {
  jobTitle: string;
  orgName: string;
  /** Posting description, truncated to {@link POSTING_EXCERPT_MAX_LENGTH}. */
  postingExcerpt: string;
  /** The current profile's summary projection ({@link summarizeProfileForDraft}). */
  profileSummary: string;
  /** The draft's language. */
  locale: string;
  /** The person's instruction in force for this moment (the default or their own text). */
  instruction: string;
}

export type GenerateInterestNoteFn = (input: DraftInterestNoteInput) => Promise<string>;

/** Injectable seams for `vi.mock`-free testing. */
export interface DraftInterestNoteDeps {
  /** LLM seam (defaults to `modelFor("fast")` + `generateText`). */
  generate?: GenerateInterestNoteFn;
  /** `experimental_telemetry` passthrough for the default generate (ADR-0020). */
  telemetry?: {
    isEnabled: boolean;
    functionId?: string;
    metadata?: Record<string, string | number | boolean>;
  };
  /** Default-generate timeout; defaults to {@link DRAFT_INTEREST_NOTE_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/** Assemble the bounded seam input from choke-read sources (the callers build it here, never by hand). */
export function buildDraftInterestNoteInput(source: {
  jobTitle: string;
  orgName: string;
  postingDescription: string;
  profile: CandidateProfile;
  locale: string;
  instruction: string;
}): DraftInterestNoteInput {
  return {
    jobTitle: source.jobTitle,
    orgName: source.orgName,
    postingExcerpt: source.postingDescription.slice(0, POSTING_EXCERPT_MAX_LENGTH),
    profileSummary: summarizeProfileForDraft(source.profile, source.locale),
    locale: source.locale,
    instruction: source.instruction,
  };
}

const defaultGenerate =
  (deps: DraftInterestNoteDeps): GenerateInterestNoteFn =>
  async (input) => {
    const { text } = await generateText({
      model: modelFor("fast"),
      abortSignal: AbortSignal.timeout(deps.timeoutMs ?? DRAFT_INTEREST_NOTE_TIMEOUT_MS),
      prompt: draftInterestNotePrompt(input),
      ...(deps.telemetry !== undefined && { experimental_telemetry: deps.telemetry }),
    });
    return text;
  };

/**
 * Draft one interest note, or `null` (the no-draft degrade). The returned string is EXACTLY what the box
 * shows as its initial text — trimmed once here, never reshaped again.
 */
export async function draftInterestNote(
  input: DraftInterestNoteInput,
  deps: DraftInterestNoteDeps = {},
): Promise<string | null> {
  try {
    const generate = deps.generate ?? defaultGenerate(deps);
    const text = (await generate(input)).trim();
    if (text === "" || text.length > DRAFT_INTEREST_NOTE_MAX_LENGTH) return null;
    if (carriesContactDetail(text)) return null;
    return text;
  } catch {
    // Timeouts and LLM errors degrade honestly: the box opens empty, nothing blocks the person's own words.
    return null;
  }
}
