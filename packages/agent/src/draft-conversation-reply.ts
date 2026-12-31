import {
  type DraftConversationReplyPromptMessage,
  type DraftConversationReplyPromptTopic,
  draftConversationReplyPrompt,
} from "@matchwire/prompts";
import { generateObject } from "ai";
import { z } from "zod";
import { PROFILE_SUMMARY_MAX_LENGTH } from "./draft-projection";
import { modelFor } from "./model";

/**
 * Reply-draft seam — draft the seeker's next reply in a chat that is already under way, or return `null` ("no
 * draft" is an honest answer; the reply box simply stays empty). The chat opened on mutual interest, the
 * company's latest message is unanswered, and the seam reads the window of that exchange: the company's latest
 * messages and what the seeker's side said between them.
 *
 * Deliberately its OWN seam rather than a generalization of the note seams: a reply answers the other side's
 * words, so its reader, length and refusal set differ, and one shared prompt would loosen every golden rubric.
 * What IS shared, byte for byte, is the STYLE — every failure band maps to `null`, nothing throws to the caller,
 * and nothing here persists or sends.
 *
 * DB-free on purpose (the `interpretSearchQuery` posture): the caller builds the projection through choke reads
 * and injects it; this seam reads NOTHING beyond the projection it was handed.
 */

/**
 * Asked for every past job, the model copies every Work line before it writes a reply that lists
 * them all, so the time grows with the Work lines: about 20 s at the 2,000-character summary cap.
 */
export const DRAFT_CONVERSATION_REPLY_TIMEOUT_MS = 30_000;

/** A reply longer than this is a runaway; the honest answer is the no-draft fallback, never a truncation. */
export const DRAFT_CONVERSATION_REPLY_MAX_LENGTH = 4_000;

/** Projection cap for each message of the window — the seam input is bounded whatever the chat holds. */
export const CONVERSATION_MESSAGE_MAX_LENGTH = 2_000;

/** The typed projection the seam reads — nothing else. */
export interface DraftConversationReplyInput {
  /** The chat window, oldest first, each body truncated to {@link CONVERSATION_MESSAGE_MAX_LENGTH}. */
  messages: DraftConversationReplyPromptMessage[];
  orgName: string;
  /** What the chat is about now; a job whose row is gone reads as no topic. */
  topic: DraftConversationReplyPromptTopic;
  /** The current profile's summary projection (`summarizeProfileForDraft`). */
  profileSummary: string;
  /** The draft's language. */
  locale: string;
}

export type GenerateConversationReplyDraftFn = (
  input: DraftConversationReplyInput,
) => Promise<string>;

/** Injectable seams for `vi.mock`-free testing. */
export interface DraftConversationReplyTextDeps {
  /** LLM seam (defaults to `modelFor("fast")` + `generateObject` over {@link conversationReplyAnswerSchema}). */
  generate?: GenerateConversationReplyDraftFn;
  /** `experimental_telemetry` passthrough for the default generate (ADR-0020). */
  telemetry?: {
    isEnabled: boolean;
    functionId?: string;
    metadata?: Record<string, string | number | boolean>;
  };
  /** Default-generate timeout; defaults to {@link DRAFT_CONVERSATION_REPLY_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/**
 * Far above the questions a window of the company's latest messages asks; a longer list is a runaway, and the
 * call degrades to `null`.
 */
export const REPLY_QUESTIONS_MAX = 50;

/**
 * Room for every line a profile summary can hold: the summary is cut at {@link PROFILE_SUMMARY_MAX_LENGTH}
 * characters, and each labelled line takes at least eight of them (its shortest label, `Work: `, a value and
 * the line break), however many work entries the profile lists.
 */
export const REPLY_PROFILE_LINES_MAX = Math.floor(PROFILE_SUMMARY_MAX_LENGTH / 8);

/**
 * The structured-output contract on the wire. `questions` comes first and is required: the model copies the
 * profile lines that answer each open question BEFORE it writes the reply, so the reply is written with the
 * answering lines (or their absence) already on the page. The provider emits required fields before optional
 * ones, so a leading field that must be written first is required. The seam keeps `reply` alone and discards
 * `questions`: the copied lines never reach the reply box, the draft row or the seeker.
 */
export const conversationReplyAnswerSchema = z.object({
  questions: z
    .array(
      z.object({
        question: z
          .string()
          .max(CONVERSATION_MESSAGE_MAX_LENGTH)
          .describe(
            "One question the company asked that the seeker has not answered yet, in a few words.",
          ),
        profileLines: z
          .array(z.string().max(PROFILE_SUMMARY_MAX_LENGTH))
          .max(REPLY_PROFILE_LINES_MAX)
          .describe(
            "Each line of the profile summary that itself states the fact the question asks about, copied word for word with its label. A Headline that only names a job title does not state experience in the field the question names. An empty array when no line states it.",
          ),
      }),
    )
    .max(REPLY_QUESTIONS_MAX)
    .describe(
      "Every question the company asked after the seeker's last message, in the order asked, each with the profile lines that answer it.",
    ),
  // unbounded-string: LLM-output mirror — the seam trims it and drops anything over DRAFT_CONVERSATION_REPLY_MAX_LENGTH, so an oversized reply never reaches the box.
  reply: z
    .string()
    .describe(
      "The seeker's reply, written from the copied lines alone: no sentence for a question with no line, and only thanks and the Headline or Summary when no question has a line.",
    ),
});

/** Assemble the bounded seam input from choke-read sources. */
export function buildDraftConversationReplyInput(source: {
  messages: readonly DraftConversationReplyPromptMessage[];
  orgName: string;
  topic: { kind: "job"; jobTitle: string | null } | { kind: "agreement" } | null;
  profileSummary: string;
  locale: string;
}): DraftConversationReplyInput {
  const topic = source.topic;
  return {
    messages: source.messages.map((message) => ({
      speaker: message.speaker,
      body: message.body.slice(0, CONVERSATION_MESSAGE_MAX_LENGTH),
    })),
    orgName: source.orgName,
    topic:
      topic === null
        ? null
        : topic.kind === "agreement"
          ? { kind: "agreement" }
          : topic.jobTitle === null
            ? null
            : { kind: "job", jobTitle: topic.jobTitle },
    profileSummary: source.profileSummary,
    locale: source.locale,
  };
}

const defaultGenerate =
  (deps: DraftConversationReplyTextDeps): GenerateConversationReplyDraftFn =>
  async (input) => {
    const { object } = await generateObject({
      model: modelFor("fast"),
      schema: conversationReplyAnswerSchema,
      abortSignal: AbortSignal.timeout(deps.timeoutMs ?? DRAFT_CONVERSATION_REPLY_TIMEOUT_MS),
      prompt: draftConversationReplyPrompt(input),
      ...(deps.telemetry !== undefined && { experimental_telemetry: deps.telemetry }),
    });
    return object.reply;
  };

/**
 * Draft one reply for the seeker's reply box, or `null` (the no-draft degrade). The returned string is EXACTLY
 * what the box is seeded with and what the seeker may send as it is — trimmed once here, then never reshaped.
 */
export async function draftConversationReplyText(
  input: DraftConversationReplyInput,
  deps: DraftConversationReplyTextDeps = {},
): Promise<string | null> {
  try {
    const generate = deps.generate ?? defaultGenerate(deps);
    const text = (await generate(input)).trim();
    if (text === "" || text.length > DRAFT_CONVERSATION_REPLY_MAX_LENGTH) return null;
    return text;
  } catch {
    // Timeouts and LLM errors degrade honestly: no draft, and the caller carries on.
    return null;
  }
}
