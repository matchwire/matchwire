import {
  buildDetectAskedProfileFactsInput,
  buildDraftConversationReplyInput,
  type DetectAskedProfileFactsDeps,
  type DraftConversationReplyTextDeps,
  detectAskedProfileFacts,
  draftConversationReplyText,
  summarizeProfileForDraft,
} from "@matchwire/agent";
import {
  type AnyDb,
  ASSESSMENT_RUN_LOCALE,
  type ConversationReplyMaterial,
  hasReplyAssistConsent,
  type LlmSpendLane,
  listPermanentlyDeclinedFactRefs,
  persons,
  readConversationReplyMaterial,
  recordConversationAskedFacts,
  setConversationReplyDraft,
} from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import {
  type CandidateProfile,
  type ConversationReplyDraftPayload,
  candidateProfileSchema,
  emptyAskableSections,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { spendLlmAttempt } from "./llm-spend";

/**
 * The chat's unanswered company messages, read once for the person alone: a
 * company-side message enqueues this task for the chat's candidate, scheduled
 * a minute later and folded per chat, and the run has TWO independent arms
 * over the same read of the chat.
 *
 * - The ASKED-FACT arm records which unreplied company messages ask the person
 *   for a fact of a profile section that is EMPTY right now — the material of
 *   the person's own "this company asked for X; nothing is written under X"
 *   card. Which sections are empty is decided mechanically
 *   (`emptyAskableSections`), excluding those the person marked as having no entries
 *   permanently (no card can stand for those); with none left the model is never
 *   called. The detection sees only the unreplied company messages — nothing
 *   of the person. A detection that finds nothing, or fails, records nothing.
 * - The DRAFT arm prepares matchwire's draft of the person's reply. matchwire
 *   never sends it; the person edits it, replaces it or sends it as it is. It
 *   generates ONCE from the window — the company's latest ten messages and
 *   what the person's side said between them — and writes the draft through
 *   the one writer. An attempt that yields nothing writes nothing.
 *
 * Neither arm runs unless the person's consent to reply assistance stands
 * when the run starts (ADR-0281): the run asks before it reads the chat, so a
 * job enqueued before the person stopped, or before the consent existed,
 * reads no message and calls no model.
 *
 * The run decides from the chat as it is NOW, and neither arm runs when there
 * is nothing unanswered: the chat is gone or not the person's, the room is
 * closed, the newest message is the person's own (already answered — by hand
 * or by their agent), or the person passed on the chat's current topic (the
 * room shows no reply box). A draft that already stands for the newest
 * message stops the DRAFT arm only. Each model attempt lands on the
 * service-wide spend ledger (ADR-0199; nothing stops the run). A model
 * failure in one arm never touches the other: each seam answers its own empty
 * result instead of throwing. A database failure is the run's failure, as it
 * is for the ledger write itself.
 *
 * Deliberately NOT narrowed by the person's search status: a chat is a
 * relationship that already exists, and "is this person running" is the
 * matching lanes' rule. A chat about the agreed terms (no job) is drafted for
 * like any other. What the generator sees of the person is
 * `summarizeProfileForDraft`'s projection — never the name, a contact channel
 * or a desired condition.
 */

/** The ledger lane the drafts spend on — the candidate's own background band. */
export const CONVERSATION_REPLY_DRAFT_LANE: LlmSpendLane = "candidate_assessment";

/** Injectable seams (defaults are the real ones). */
export interface ConversationReplyDraftDeps {
  /** The run's "now" — the draft's `generated_at` and the ledger's day. */
  now?: () => Date;
  /** The draft seam's deps (tests inject `generate`). */
  draft?: DraftConversationReplyTextDeps;
  /** The asked-fact detection seam's deps (tests inject `detect`). */
  askedFacts?: DetectAskedProfileFactsDeps;
}

/** Why a run drafted nothing without calling the model. */
type ConversationReplyDraftSkip =
  /** The person's consent to reply assistance does not stand — the chat is not read. */
  "no_consent" | "not_found" | "closed" | "already_replied" | "passed" | "draft_stands";

/** The draft arm's outcome. */
type ConversationReplyDraftOutcome =
  | { outcome: "drafted" }
  /** The generator yielded nothing — no draft stands. */
  | { outcome: "empty" }
  | { outcome: "skipped"; reason: ConversationReplyDraftSkip };

/** One run's observable outcome (the worker logs it): the draft arm's, and how many asks were newly recorded. */
export type ConversationReplyDraftResult = ConversationReplyDraftOutcome & { askedFacts: number };

const skipped = (reason: ConversationReplyDraftSkip): ConversationReplyDraftOutcome => ({
  outcome: "skipped",
  reason,
});

/** Read one chat's unanswered company messages for its candidate (the task body). */
export async function runConversationReplyDraft(
  db: AnyDb,
  payload: ConversationReplyDraftPayload,
  deps: ConversationReplyDraftDeps = {},
): Promise<ConversationReplyDraftResult> {
  const nothing = (reason: ConversationReplyDraftSkip): ConversationReplyDraftResult => ({
    ...skipped(reason),
    askedFacts: 0,
  });
  if (!(await hasReplyAssistConsent(db, payload.personId))) return nothing("no_consent");
  const material = await readConversationReplyMaterial(db, payload);
  if (material === null) return nothing("not_found");
  if (material.closed) return nothing("closed");
  if (material.latestMessage === null || material.latestMessage.speaker !== "company") {
    return nothing("already_replied");
  }
  if (material.passed) return nothing("passed");
  const [person] = await db
    .select({ resume: persons.resume })
    .from(persons)
    .where(eq(persons.id, payload.personId))
    .limit(1);
  if (person === undefined) return nothing("not_found");
  const profile = candidateProfileSchema.parse(person.resume);

  const now = deps.now?.() ?? new Date();
  const askedFacts = await recordAskedFacts(db, payload, material, profile, now, deps);
  const draft = await prepareDraft(
    db,
    payload,
    material,
    material.latestMessage.id,
    profile,
    now,
    deps,
  );
  return { ...draft, askedFacts };
}

/** The asked-fact arm: how many asks it newly recorded. */
async function recordAskedFacts(
  db: AnyDb,
  payload: ConversationReplyDraftPayload,
  material: ConversationReplyMaterial,
  profile: CandidateProfile,
  now: Date,
  deps: ConversationReplyDraftDeps,
): Promise<number> {
  if (material.unreplied.length === 0) return 0;
  const empty = emptyAskableSections(profile);
  if (empty.length === 0) return 0;
  const declined = new Set(
    await listPermanentlyDeclinedFactRefs(db, { personId: payload.personId }),
  );
  const sections = empty.filter((section) => !declined.has(section));
  if (sections.length === 0) return 0;
  const asked = await spendLlmAttempt(db, { lane: CONVERSATION_REPLY_DRAFT_LANE, now }, () =>
    detectAskedProfileFacts(
      buildDetectAskedProfileFactsInput({ messages: material.unreplied, sections }),
      { telemetry: telemetrySettings("detect-asked-profile-facts"), ...deps.askedFacts },
    ),
  );
  if (asked.length === 0) return 0;
  return await recordConversationAskedFacts(db, {
    threadId: payload.threadId,
    personId: payload.personId,
    asked,
    recordedAt: now,
  });
}

/** The draft arm. */
async function prepareDraft(
  db: AnyDb,
  payload: ConversationReplyDraftPayload,
  material: ConversationReplyMaterial,
  latestMessageId: string,
  profile: CandidateProfile,
  now: Date,
  deps: ConversationReplyDraftDeps,
): Promise<ConversationReplyDraftOutcome> {
  if (material.draftStands) return skipped("draft_stands");
  const text = await spendLlmAttempt(db, { lane: CONVERSATION_REPLY_DRAFT_LANE, now }, () =>
    draftConversationReplyText(
      buildDraftConversationReplyInput({
        messages: material.window,
        orgName: material.companyName ?? "",
        topic: material.topic,
        profileSummary: summarizeProfileForDraft(profile, ASSESSMENT_RUN_LOCALE),
        locale: ASSESSMENT_RUN_LOCALE,
      }),
      { telemetry: telemetrySettings("draft-conversation-reply"), ...deps.draft },
    ),
  );
  if (text === null) return { outcome: "empty" };
  // The draft answers the message the window ended on. Were the chat to move
  // between the read and this write, the row simply does not stand (the read
  // decides that), and the message that moved it enqueued the next run.
  const written = await setConversationReplyDraft(db, {
    threadId: payload.threadId,
    personId: payload.personId,
    messageId: latestMessageId,
    body: text,
    generatedAt: now,
  });
  return written ? { outcome: "drafted" } : skipped("not_found");
}
