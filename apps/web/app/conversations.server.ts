import {
  type AgreedTermsSelection,
  ASSESSMENT_RUN_LOCALE,
  type AgentActivityEventEntry,
  CandidacyRefusedError,
  endSelection,
  getPersonToken,
  InvalidCandidacyTransitionError,
  listAgreedTermsSelections,
  getConversationReplyDraft,
  getDb,
  getConversationForPerson,
  grantReplyAssistConsent,
  hasReplyAssistConsent,
  type InterestRefusalReason,
  listAgentActivityEventsForPersonJob,
  listConversationsForPerson,
  MessagingRefusedError,
  openAgreementForPersonThread,
  postMessage,
  ProposalRequestRefusedError,
  ReplyAssistConsentRefusedError,
  readConversationReplyMaterial,
  setConversationReplyDraft,
  type ProposalRequestRefusalReason,
  requestProposal,
  type ConversationDetail,
  type ConversationEntry,
  type ConversationTriageState,
  conversationTriageState,
} from "@matchwire/db";
import { type DisclosureContext, POST_MESSAGE_INPUT_VERSION } from "@matchwire/schema";
import { loadProfile } from "./profile.server";
import {
  checkRewriteRateLimit,
  type DraftChatReplyDeps,
  draftChatReplyText,
} from "./rewrite.server";

/**
 * Server-side conversation-inbox data access (ADR-0077): React Router loaders/actions call the `@matchwire/db` read
 * model and the existing choke points directly, using the same seams as MCP tools. The web tier acts only on
 * the SESSION person's own scouts (`personId` always comes from the session, never the form); accept/decline
 * actions go through `recordInterest` (the single interests writer, ADR-0084) and replies through
 * `postMessage` (the single message writer, ADR-0069) — this module adds no write path.
 */

/** Why a reply/triage action was refused — web-tier vocabulary over the typed errors. */
export type ConversationActionRefusalReason =
  | InterestRefusalReason
  /** Not the session person's scout thread (nonexistent or not-own — one indistinguishable not-found). */
  | "conversation_not_found"
  /** The sharing-end clock closed this room — a read-only record. */
  | "thread_closed";

/** A list entry with its server-derived triage bucket. */
export type ConversationInboxEntry = ConversationEntry & { triageState: ConversationTriageState };

/** The thread view with its derived triage bucket. */
export type ConversationInboxDetail = ConversationDetail & { triageState: ConversationTriageState };

/** The person's conversations, latest activity first (the inbox read). */
export async function loadConversationInbox(personId: string): Promise<ConversationInboxEntry[]> {
  const entries = await listConversationsForPerson(getDb(), personId);
  return entries.map((entry) => ({
    ...entry,
    triageState: conversationTriageState(entry.triage.mine),
  }));
}

/** One own scout with its messages; `null` = one indistinguishable not-found. */
export async function loadConversation(input: {
  personId: string;
  threadId: string;
}): Promise<ConversationInboxDetail | null> {
  const detail = await getConversationForPerson(getDb(), input);
  if (detail === null) return null;
  return { ...detail, triageState: conversationTriageState(detail.triage.mine) };
}

/**
 * The pair's real agent-activity facts determine whether the scout room shows
 * agent narration system rows; they appear only when a row exists here.
 */
export async function loadConversationAgentActivity(
  context: DisclosureContext,
  input: { personId: string; jobId: string },
): Promise<AgentActivityEventEntry[]> {
  return await listAgentActivityEventsForPersonJob(getDb(), context, input);
}

export type ReplyActionResult = { ok: true } | { refused: ConversationActionRefusalReason };

/**
 * Post a plain-text reply on the session person's own scout thread.
 * Ownership is checked through the same not-found read the detail page uses;
 * the seam notifies the employer via the existing `message_received` path.
 */
export async function replyToConversation(input: {
  personId: string;
  threadId: string;
  body: string;
}): Promise<ReplyActionResult> {
  const db = getDb();
  const own = await getConversationForPerson(db, {
    personId: input.personId,
    threadId: input.threadId,
  });
  if (own === null) {
    return { refused: "conversation_not_found" };
  }
  try {
    await postMessage(
      db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: input.threadId,
        senderPersonId: input.personId,
        body: input.body,
      },
      // The candidate's own scout room: this surface only ever speaks for the
      // session candidate.
      "candidate",
    );
  } catch (error) {
    // A clock-closed room is a form-level refusal, never a 500 —
    // the seam already wrote nothing.
    if (error instanceof MessagingRefusedError && error.reason === "thread_closed") {
      return { refused: "thread_closed" };
    }
    throw error;
  }
  return { ok: true };
}

export type ProposalRequestActionResult = { ok: true } | { refused: ProposalRequestRefusalReason };

/**
 * The candidate's "please propose another job" from their own chat (ADR-0231): the seam
 * resolves the chat through the person's OWN candidate
 * participation, so a missing, foreign or closed chat is one refusal
 * (`no_open_thread`) and an open request of the pair is `already_requested`;
 * both write nothing. The company's staff hear of it on the reply arm's
 * forward set, each member whose page of the chat lists the request
 * (`proposal_requested`).
 */
export async function requestProposalFromConversation(input: {
  personId: string;
  threadId: string;
}): Promise<ProposalRequestActionResult> {
  try {
    await requestProposal(getDb(), { personId: input.personId, threadId: input.threadId });
  } catch (error) {
    if (error instanceof ProposalRequestRefusedError) return { refused: error.reason };
    throw error;
  }
  return { ok: true };
}

/** The person's agreement record awaiting their answer on one chat, or null — the room's one-line ring to Decisions. */
export async function loadOpenAgreement(input: {
  personId: string;
  threadId: string;
}): Promise<{ id: string; recordedAt: Date } | null> {
  return await openAgreementForPersonThread(getDb(), input);
}

/**
 * matchwire's standing draft of the session person's next reply in one chat,
 * or `null` — the reply box's initial text. Stands only while the
 * company's message it answers is still the chat's newest and the room is
 * open; somebody else's chat reads the same `null`. Reading prepares nothing
 * (D-052): generation happens when a company message arrives and when the person requests a draft.
 */
export async function loadConversationReplyDraft(input: {
  personId: string;
  threadId: string;
}): Promise<string | null> {
  return await getConversationReplyDraft(getDb(), input);
}

/** Injectable seam of {@link redraftConversationReply} — tests inject the generator. */
export interface RedraftConversationReplyDeps {
  draft?: DraftChatReplyDeps;
  now?: () => Date;
}

/**
 * The chat's draft action: matchwire's draft of the person's reply
 * from the window as it stands when the button is pressed, with the
 * same generator the arrival-time preparation uses, and write it through the
 * one draft writer. Refuses `nothing_to_answer` — writing nothing and calling
 * no model — unless the chat is the person's own, open, not passed, and its
 * newest message is the company's: there must be words to reply to. A
 * generator that yields nothing leaves the stored draft as it was and answers
 * `null` (the box keeps the person's text and a toast says so). Synchronous by
 * design — the person is waiting — under the rewrite seam's rate limit
 * (`rate_limited`), held HERE so every route offering the button pays it.
 * Nothing here is sent: the draft is the box's text.
 *
 * The draft sends the company's messages to the model provider, so it runs
 * only while the person's consent to reply assistance stands (ADR-0281).
 * `consent` is the notice version the person agreed to on the screen in this
 * same press: it is recorded first, and a version other than the one in force
 * records nothing. Without a standing consent the answer is
 * `consent_required`, before the chat is read.
 */
export async function redraftConversationReply(
  session: { personId: string },
  input: { threadId: string; consent?: string },
  deps: RedraftConversationReplyDeps = {},
): Promise<
  { draft: string | null } | { refused: "nothing_to_answer" | "rate_limited" | "consent_required" }
> {
  const db = getDb();
  if (input.consent !== undefined) {
    try {
      await grantReplyAssistConsent(db, {
        personId: session.personId,
        noticeVersion: input.consent,
      });
    } catch (error) {
      if (!(error instanceof ReplyAssistConsentRefusedError)) throw error;
    }
  }
  if (!(await hasReplyAssistConsent(db, session.personId))) {
    return { refused: "consent_required" };
  }
  const material = await readConversationReplyMaterial(db, {
    personId: session.personId,
    threadId: input.threadId,
  });
  if (
    material === null ||
    material.closed ||
    material.passed ||
    material.latestMessage?.speaker !== "company"
  ) {
    return { refused: "nothing_to_answer" };
  }
  if (!(await checkRewriteRateLimit(`candidate:${session.personId}`))) {
    return { refused: "rate_limited" };
  }
  const profile = await loadProfile(session.personId);
  if (profile === null) return { draft: null };
  const draft = await draftChatReplyText(
    {
      messages: material.window,
      orgName: material.companyName ?? "",
      topic: material.topic,
      profile: profile.resume,
      locale: ASSESSMENT_RUN_LOCALE,
    },
    deps.draft,
  );
  if (draft === null) return { draft: null };
  await setConversationReplyDraft(db, {
    threadId: input.threadId,
    personId: session.personId,
    messageId: material.latestMessage.id,
    body: draft,
    generatedAt: deps.now?.() ?? new Date(),
  });
  return { draft };
}

/**
 * The agreed terms of one of the person's chats, newest first, each with
 * whether its selection still runs — the chat's rail draws the withdrawal on a
 * running one and the end on an ended one.
 */
export async function loadAgreedTermsSelections(input: {
  personId: string;
  threadId: string;
}): Promise<AgreedTermsSelection[]> {
  return await listAgreedTermsSelections(getDb(), input);
}

/** Why ending agreed terms from the chat was refused. */
export type EndAgreedTermsRefusalReason =
  /** Not this person's agreed terms of this chat, or their chat is closed. */
  | "agreement_not_available"
  /** The selection on the terms has already ended. */
  | "invalid_transition";

/**
 * The person ends the selection on agreed terms of THIS chat — also before
 * any interview was proposed, when no selection record exists yet. The terms
 * must be among the chat's own: an id of another chat, or of another person,
 * is one refusal that writes nothing. The company is not notified
 * (ADR-0084); the actor recorded is the person.
 */
export async function endAgreedTermsFromConversation(input: {
  personId: string;
  threadId: string;
  agreementId: string;
}): Promise<{ ok: true } | { refused: EndAgreedTermsRefusalReason }> {
  const db = getDb();
  const ofChat = await listAgreedTermsSelections(db, {
    personId: input.personId,
    threadId: input.threadId,
  });
  if (!ofChat.some((terms) => terms.agreementId === input.agreementId)) {
    return { refused: "agreement_not_available" };
  }
  const actorToken = await getPersonToken(db, input.personId);
  if (actorToken === null) return { refused: "agreement_not_available" };
  try {
    await endSelection(
      db,
      { side: "candidate", personId: input.personId },
      { seat: { kind: "agreement", agreementId: input.agreementId }, actorToken },
    );
    return { ok: true };
  } catch (error) {
    if (error instanceof InvalidCandidacyTransitionError) return { refused: "invalid_transition" };
    if (error instanceof CandidacyRefusedError && error.reason === "agreement_not_available") {
      return { refused: "agreement_not_available" };
    }
    throw error;
  }
}
