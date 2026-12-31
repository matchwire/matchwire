import { detectAskedProfileFactsPrompt } from "@matchwire/prompts";
import {
  type AskedProfileFactCandidate,
  askedFactMessageRef,
  seatAskedProfileFacts,
  type UnansweredQuestionSectionId,
} from "@matchwire/schema";
import { generateObject } from "ai";
import { z } from "zod";
import { modelFor } from "./model";

/**
 * Asked-fact detection seam — read the company's messages a job seeker has not replied to yet and answer which
 * of them ask the seeker for a fact of one of the seeker's EMPTY profile sections, as (message id, section)
 * pairs. `[]` is an honest answer and every failure band maps to it: a timeout, an LLM error and a malformed
 * answer all read as "nothing detected", and nothing throws to the caller.
 *
 * The model's freedom is WHICH supplied message it names and WHICH supplied section — `seatAskedProfileFacts`
 * enforces both mechanically, so a hallucinated reference, a section outside the vocabulary, and a section the
 * profile already fills can never leave this seam. Whether a section is empty is the CALLER's mechanical
 * decision (`emptyAskableSections`); the model never sees the profile or the seeker's words, and returns no
 * text of any message.
 *
 * DB-free on purpose (the `draftConversationReplyText` posture): the caller owns rows and transactions.
 */

/** Background detection inside the worker; the answer is a handful of short pairs. */
export const DETECT_ASKED_PROFILE_FACTS_TIMEOUT_MS = 8_000;

/** The message window's hard ceiling — the reference-name alphabet (`askedFactMessageRef`). */
export const DETECT_ASKED_PROFILE_FACTS_MAX_MESSAGES = 26;

/** Projection cap for each message — the seam input is bounded whatever the chat holds. */
export const ASKED_PROFILE_FACT_MESSAGE_MAX_LENGTH = 2_000;

/** The typed projection the seam reads — nothing else. */
export interface DetectAskedProfileFactsInput {
  /** The unreplied company messages, oldest first, each under its reference name. */
  messages: Array<{ ref: string; messageId: string; body: string }>;
  /** The profile sections that are empty right now — the only ones that may be named. */
  sections: UnansweredQuestionSectionId[];
}

/** One detected ask: the company-side message, and the empty section holding the fact it asks for. */
export interface DetectedAskedProfileFact {
  messageId: string;
  sectionId: UnansweredQuestionSectionId;
}

export type DetectAskedProfileFactsFn = (
  input: DetectAskedProfileFactsInput,
) => Promise<{ asked: AskedProfileFactCandidate[] }>;

/** Injectable seams for `vi.mock`-free testing. */
export interface DetectAskedProfileFactsDeps {
  /** LLM seam (defaults to `modelFor("fast")` + `generateObject`). */
  detect?: DetectAskedProfileFactsFn;
  /** `experimental_telemetry` passthrough for the default detect (ADR-0020). */
  telemetry?: {
    isEnabled: boolean;
    functionId?: string;
    metadata?: Record<string, string | number | boolean>;
  };
  /** Default-detect timeout; defaults to {@link DETECT_ASKED_PROFILE_FACTS_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/**
 * The structured-output contract on the wire. Bare strings on purpose: a hallucinated reference or section
 * is a value the seating drops, not a schema failure that would discard the good pairs beside it.
 */
export const askedProfileFactsExtractionSchema = z.object({
  asked: z
    .array(
      z.object({
        // unbounded-string: LLM-output mirror — seatAskedProfileFacts admits only refs the caller actually supplied, so an oversized value can never seat.
        messageRef: z.string().describe("A reference name copied exactly from the messages."),
        // unbounded-string: LLM-output mirror — the seat parses this against the closed section enum and the supplied empty sections; anything else drops.
        sectionId: z.string().describe("A section id copied exactly from the listed sections."),
      }),
    )
    .describe("One pair per (message, listed fact it asks the seeker for); empty when none."),
});

/**
 * Assemble the bounded seam input: the LAST {@link DETECT_ASKED_PROFILE_FACTS_MAX_MESSAGES} messages keep
 * their order and get their reference names, each body cut at {@link ASKED_PROFILE_FACT_MESSAGE_MAX_LENGTH}.
 */
export function buildDetectAskedProfileFactsInput(source: {
  messages: ReadonlyArray<{ id: string; body: string }>;
  sections: readonly UnansweredQuestionSectionId[];
}): DetectAskedProfileFactsInput {
  return {
    messages: source.messages
      .slice(-DETECT_ASKED_PROFILE_FACTS_MAX_MESSAGES)
      .map((message, index) => ({
        ref: askedFactMessageRef(index),
        messageId: message.id,
        body: message.body.slice(0, ASKED_PROFILE_FACT_MESSAGE_MAX_LENGTH),
      })),
    sections: [...source.sections],
  };
}

const defaultDetect =
  (deps: DetectAskedProfileFactsDeps): DetectAskedProfileFactsFn =>
  async (input) => {
    const { object } = await generateObject({
      model: modelFor("fast"),
      schema: askedProfileFactsExtractionSchema,
      abortSignal: AbortSignal.timeout(deps.timeoutMs ?? DETECT_ASKED_PROFILE_FACTS_TIMEOUT_MS),
      prompt: detectAskedProfileFactsPrompt({
        messages: input.messages.map((message) => ({ ref: message.ref, body: message.body })),
        sections: input.sections,
      }),
      ...(deps.telemetry !== undefined && { experimental_telemetry: deps.telemetry }),
    });
    return object;
  };

/**
 * Detect the asks, seated. With no message or no empty section there is nothing to ask the model, and it is
 * not called.
 */
export async function detectAskedProfileFacts(
  input: DetectAskedProfileFactsInput,
  deps: DetectAskedProfileFactsDeps = {},
): Promise<DetectedAskedProfileFact[]> {
  if (input.messages.length === 0 || input.sections.length === 0) return [];
  let answer: unknown;
  try {
    const detect = deps.detect ?? defaultDetect(deps);
    answer = await detect(input);
  } catch {
    // Timeouts and LLM errors degrade honestly: nothing detected, and the caller carries on.
    return [];
  }
  const parsed = askedProfileFactsExtractionSchema.safeParse(answer);
  if (!parsed.success) return [];
  return seatAskedProfileFacts(parsed.data.asked, {
    messages: input.messages,
    sections: input.sections,
  }).seated;
}
