import { createSoftRateLimit } from "./rate-limit-fail-open.server";
import {
  buildDraftConversationReplyInput,
  buildDraftInterestNoteInput,
  type DraftConversationReplyTextDeps,
  type DraftInterestNoteDeps,
  draftConversationReplyText,
  draftInterestNote,
  modelFor,
  summarizeProfileForDraft,
} from "@matchwire/agent";
import { getDb, type LlmSpendSeam, llmSpendSeam } from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import { FACT_NEEDED_SENTINEL, rewritePrompt } from "@matchwire/prompts";
import {
  BASICS_SUMMARY_MAX_LENGTH,
  type CandidateProfile,
  COMPANY_INTRO_MAX_LENGTH,
  EVALUATION_COMMENT_MAX_LENGTH,
  INTEREST_NOTE_MAX_LENGTH,
  JOB_BRIEF_FIELD_MAX_LENGTH,
  JOB_DESCRIPTION_MAX_LENGTH,
  MESSAGE_BODY_MAX_LENGTH,
  RESUME_ENTRY_TEXT_MAX_LENGTH,
} from "@matchwire/schema";
import { generateText } from "ai";

/**
 * The LLM rewrite seam performs fact-preserving recomposition (the source-material principle) behind the profile
 * "Polish" button and the instructed rewrite UI. `modelFor("fast")` + `generateText`, per-call telemetry
 * (ADR-0018/0020). Nothing here persists anything — the action returns text, the form decides, the normal save
 * path commits — except the one row every attempt lands on the daily LLM spend ledger (ADR-0199): each model
 * call this file makes runs inside `spend`, one attempt per call, success or failure alike, so a person's press
 * is counted beside the worker's floors. The ledger observes and never stops a press; a ledger the database
 * cannot take is the same failure as the model's (the action's 502, the redraft's toast).
 */

export const REWRITE_TEXT_MAX = 4000;
export const REWRITE_INSTRUCTION_MAX = 200;

/**
 * Closed field vocabulary. The fieldContext sentence lives server-side (the
 * client only sends the id — keeps the prompt-injection surface small).
 * `maxLength` is the DESTINATION write boundary's ceiling (ADR-0153): the
 * prompt weaves it in, and the seam re-generates once then fails on an
 * over-ceiling result — never truncates and never returns unsaveable text.
 */
const REWRITE_FIELD_CONTEXTS: Record<string, { context: string; maxLength: number }> = {
  "work.summary": {
    context: "A work achievements field on a candidate profile. One or two lines per role.",
    maxLength: RESUME_ENTRY_TEXT_MAX_LENGTH,
  },
  "basics.summary": {
    context:
      "A self-introduction (short biography) on a candidate profile. A few short paragraphs.",
    maxLength: BASICS_SUMMARY_MAX_LENGTH,
  },
  "import.draft.summary": {
    context:
      "A drafted work achievements field grown from an imported source, being reviewed before it enters the candidate profile. One or two lines per role.",
    maxLength: RESUME_ENTRY_TEXT_MAX_LENGTH,
  },
  // Employer fields (company intro / job description / four brief fields) use the same seam; only the field
  // vocabulary changes, not the prompt.
  "company.intro": {
    context:
      "A company introduction on an employer's company page, written in Markdown. A few short sections about the business, its values, and the working environment.",
    maxLength: COMPANY_INTRO_MAX_LENGTH,
  },
  "job.description": {
    context:
      "The job description of a job posting, written in Markdown. Prose sections about the business, the team, the day-to-day work, and benefits.",
    maxLength: JOB_DESCRIPTION_MAX_LENGTH,
  },
  "job.tell.meetCriteria": {
    context:
      "A private brief field for the employer's hiring agent: the criteria for deciding to MEET a candidate. Plain free text, never shown to candidates.",
    maxLength: JOB_BRIEF_FIELD_MAX_LENGTH,
  },
  "job.tell.declineCriteria": {
    context:
      "A private brief field for the employer's hiring agent: the conditions for politely declining a candidate. Plain free text, never shown to candidates.",
    maxLength: JOB_BRIEF_FIELD_MAX_LENGTH,
  },
  "job.tell.salaryLatitude": {
    context:
      "A private brief field for the employer's hiring agent: how much salary latitude actually exists, in the same words one would use to hand over to a colleague. Plain free text, never shown to candidates.",
    maxLength: JOB_BRIEF_FIELD_MAX_LENGTH,
  },
  "job.tell.talkingPoints": {
    context:
      "A private brief field for the employer's hiring agent: what to especially talk about for this particular job. Plain free text, never shown to candidates.",
    maxLength: JOB_BRIEF_FIELD_MAX_LENGTH,
  },
  // The decision card's inline reply: the employer's message to
  // a candidate, sent as written — polite, concise, no added facts.
  "message.reply": {
    context:
      "A reply from the hiring team to a candidate in a conversation thread. Plain text, polite and concise; keep the sender's facts and intent, never add new facts or commitments.",
    maxLength: MESSAGE_BODY_MAX_LENGTH,
  },
  // The chat's reply box on the candidate side: the person's own
  // reply to the company — whether they wrote it or started from matchwire's
  // draft — polished, never given a fact or a promise they did not write. A
  // separate row from `message.reply`: the writer, the reader and the stance
  // are the other way round.
  "conversation.reply": {
    context:
      "A candidate's reply to a company in a chat that is already under way: first person, addressed to the company, plain text, polite and concise. Keep the candidate's facts and intent; never add facts, never add a commitment, a date, a salary figure, the person's name or contact details.",
    maxLength: MESSAGE_BODY_MAX_LENGTH,
  },
  // The match card's note to the company (ADR-0235 §2): the person's own
  // first-person word sent with their interest — polished, never rewritten
  // into a pitch, and never given a name or a contact the person left out.
  "interest.note": {
    context:
      "A candidate's short note to a company, sent with their interest in the company's job posting: first person, addressed to the company, a few sentences. Keep the candidate's facts and intent; never add facts, never add the person's name, contact details or salary wishes.",
    maxLength: INTEREST_NOTE_MAX_LENGTH,
  },
  // The evaluation page's comment: an interviewer's reason for
  // the grade, read by whoever asked — internal, concise, fact-preserving.
  "evaluation.note": {
    context:
      "An interviewer's comment on a candidate evaluation: the reason behind the grade, read by the colleague who asked for the evaluation. Plain text, concise and concrete; keep the evaluator's observations and judgement, never add facts, never soften or harden the verdict.",
    maxLength: EVALUATION_COMMENT_MAX_LENGTH,
  },
};

/**
 * The server-side fieldContext for a rewrite target (ceiling sentence
 * included), or undefined for an unknown field.
 */
export function rewriteFieldContext(field: string): string | undefined {
  const spec = rewriteFieldSpec(field);
  return spec === undefined
    ? undefined
    : `${spec.context} The result must stay within ${spec.maxLength} characters.`;
}

function rewriteFieldSpec(field: string): { context: string; maxLength: number } | undefined {
  // Object.hasOwn: prototype keys ("__proto__", "constructor", …) must not
  // leak inherited values past the closed vocabulary.
  return Object.hasOwn(REWRITE_FIELD_CONTEXTS, field) ? REWRITE_FIELD_CONTEXTS[field] : undefined;
}

export type RewriteInput =
  | { kind: "beautify"; field: string; text: string; fieldContext: string }
  | {
      kind: "instructed";
      field: string;
      text: string;
      instruction: string;
      fieldContext: string;
    };

export interface RewriteDeps {
  /** Injectable for unit tests; defaults to the real `generateText`. */
  generate?: typeof generateText;
  /** The spend ledger's seam; defaults to the ledger over `getDb()`. */
  spend?: LlmSpendSeam;
}

/**
 * The seam's parsed result. The answer is plain text (`generateText`); the ONE
 * structured bit is the sentinel FIRST line `FACT_NEEDED:` — an instructed
 * rewrite that would need facts missing from the input comes back as a
 * question instead of a rewrite. beautify never returns `fact_needed`
 * (its prompt has no sentinel arm — the parser only looks on instructed).
 */
export type RewriteResult =
  | { kind: "rewritten"; text: string }
  | { kind: "fact_needed"; question: string };

function isFactNeededQuestion(input: RewriteInput, trimmed: string) {
  return input.kind === "instructed" && trimmed.startsWith(FACT_NEEDED_SENTINEL);
}

/**
 * Rewrite one field's text. Throws on LLM failure (the action maps it to a
 * 502) and returns the parsed trimmed result otherwise. An over-ceiling
 * result triggers ONE stricter regeneration; a second overrun throws like
 * any other seam failure — the text is never truncated and never returned
 * unsaveable (ADR-0153).
 */
export async function rewriteText(
  input: RewriteInput,
  deps: RewriteDeps = {},
): Promise<RewriteResult> {
  const generate = deps.generate ?? generateText;
  const spend = deps.spend ?? llmSpendSeam(getDb());
  const maxLength = rewriteFieldSpec(input.field)?.maxLength;
  const prompt =
    input.kind === "beautify"
      ? rewritePrompt({ kind: "beautify", text: input.text, fieldContext: input.fieldContext })
      : rewritePrompt({
          kind: "instructed",
          text: input.text,
          instruction: input.instruction,
          fieldContext: input.fieldContext,
        });
  // One ledger row per generation: the over-ceiling retry below is a second
  // attempt and lands its own row (ADR-0199's attempt granularity).
  const generateOnce = async (attemptPrompt: string): Promise<RewriteResult> => {
    const { text } = await spend("rewrite", () =>
      generate({
        model: modelFor("fast"),
        prompt: attemptPrompt,
        // functionId `rewrite-field` is what the Langfuse UI filters on.
        experimental_telemetry: telemetrySettings("rewrite-field", {
          kind: input.kind,
          field: input.field,
        }),
      }),
    );
    const trimmed = text.trim();
    // Sentinel = the FIRST line only. A body that merely CONTAINS the marker
    // further in stays an ordinary rewrite.
    if (isFactNeededQuestion(input, trimmed)) {
      return {
        kind: "fact_needed",
        question: trimmed.slice(FACT_NEEDED_SENTINEL.length).trim(),
      };
    }
    return { kind: "rewritten", text: trimmed };
  };

  const first = await generateOnce(prompt);
  const needsNoRetry =
    maxLength === undefined || first.kind !== "rewritten" || first.text.length <= maxLength;
  if (needsNoRetry) {
    return first;
  }
  // Strengthened retry: appended, so the prompt prefix (and its provider
  // cache entry) stays shared with the first attempt.
  const retry = await generateOnce(
    `${prompt}\n\nThe previous attempt exceeded ${maxLength} characters. Rewrite again and keep the result within ${maxLength} characters.`,
  );
  if (retry.kind === "rewritten" && retry.text.length > maxLength) {
    throw new Error(`rewrite output exceeded ${maxLength} characters twice for ${input.field}`);
  }
  return retry;
}

/**
 * Sliding-window limit: 10 rewrites/min per `${organizationId}:${personId}`.
 * Returns true when the call may proceed. Without Redis (dev) the limit
 * soft-skips — the repo's `isCacheEnabled()` posture. Redis configured but
 * failing lets the call proceed: the limiter is abuse protection, not a
 * correctness gate, and must not 500 the feature.
 */
export const checkRewriteRateLimit = createSoftRateLimit({
  requests: 10,
  window: "1 m",
  prefix: "mw:rl:rewrite",
});

/** Injectable seam of {@link draftMatchNoteText} — tests inject the generator and the ledger. */
export type DraftMatchNoteDeps = DraftInterestNoteDeps & { spend?: LlmSpendSeam };

/**
 * Draft generator (ADR-0235 §2 and §4, D-087, D-115): matchwire's draft of
 * the person's note to the company, from the same interest-note generator
 * the round's preparation job uses, under the instruction the caller read
 * at the moment the button was pressed — behind this file's LLM discipline
 * (telemetry, the caller's rate limit, the profile projection that carries
 * no name, contact or desired condition). `null` is the generator's own
 * degrade: nothing to write, never an error.
 */
export async function draftMatchNoteText(
  input: {
    jobTitle: string;
    orgName: string;
    postingDescription: string;
    profile: CandidateProfile;
    locale: string;
    /** The person's instruction in force for the moment (the default or their own text). */
    instruction: string;
  },
  deps: DraftMatchNoteDeps = {},
): Promise<string | null> {
  const { spend = llmSpendSeam(getDb()), ...generator } = deps;
  // The generator degrades to `null` on its own failure, so the ledger row is
  // the one trace a failed press leaves; the row is written either way.
  return await spend("draft_request", () =>
    draftInterestNote(buildDraftInterestNoteInput(input), {
      telemetry: telemetrySettings("draft-match-note"),
      ...generator,
    }),
  );
}

/** Injectable seam of {@link draftChatReplyText} — tests inject the generator and the ledger. */
export type DraftChatReplyDeps = DraftConversationReplyTextDeps & { spend?: LlmSpendSeam };

/**
 * The chat's reply draft generator: matchwire's draft of the person's
 * next reply, from the same reply generator the arrival-time preparation job
 * uses, over the window the caller read at the moment the button was pressed
 * — behind this file's LLM discipline (telemetry, the caller's rate limit,
 * the profile projection that carries no name, contact or desired condition).
 * `null` is the generator's own degrade: nothing to write, never an error.
 */
export async function draftChatReplyText(
  input: {
    messages: ReadonlyArray<{ speaker: "company" | "person"; body: string }>;
    orgName: string;
    topic: { kind: "job"; jobTitle: string | null } | { kind: "agreement" } | null;
    profile: CandidateProfile;
    locale: string;
  },
  deps: DraftChatReplyDeps = {},
): Promise<string | null> {
  const { spend = llmSpendSeam(getDb()), ...generator } = deps;
  return await spend("draft_request", () =>
    draftConversationReplyText(
      buildDraftConversationReplyInput({
        messages: input.messages,
        orgName: input.orgName,
        topic: input.topic,
        profileSummary: summarizeProfileForDraft(input.profile, input.locale),
        locale: input.locale,
      }),
      { telemetry: telemetrySettings("draft-conversation-reply"), ...generator },
    ),
  );
}
