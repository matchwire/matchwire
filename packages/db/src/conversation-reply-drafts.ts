import { MESSAGE_BODY_MAX_LENGTH } from "@matchwire/schema";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import {
  CONVERSATION_INBOUND_CONTEXT_LIMIT,
  conversationTriageState,
  getConversationForPerson,
} from "./conversation-inbox";
import { UUID_PATTERN } from "./ids";
import { conversationReplyDrafts, messages, threadParticipants, threads } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The reply-draft seam — the ONE writer and the readers of
 * `conversation_reply_drafts` (registered in `CHOKE_WRITE_PROTECTION`,
 * ADR-0101): matchwire's draft of the person's next reply in a chat.
 *
 * A draft STANDS only while the company-side message it answers is still the
 * chat's newest message and the chat is open. That is decided at READ time
 * ({@link getConversationReplyDraft}) — a reply by the person or their agent,
 * a further company message, or the room's closure each make the row
 * unreadable without any delete, and the next preparation overwrites it.
 *
 * The draft is its owner's alone: every read of it comes through this module
 * keyed on the person's own candidate-side participation, and no
 * company-side read joins the table. matchwire never sends it — the reply
 * itself still goes through `postMessage`, by the person's own hand or their
 * agent's.
 */

/** Per-message cap of the material window — the generator's input is bounded whatever the chat holds. */
export const CONVERSATION_REPLY_MESSAGE_MAX_LENGTH = 2_000;

/** Who said one line of the material window, from the draft owner's seat. */
export type ConversationReplySpeaker = "company" | "person";

export interface ConversationReplyWindowMessage {
  speaker: ConversationReplySpeaker;
  /** The message body, cut at {@link CONVERSATION_REPLY_MESSAGE_MAX_LENGTH}. */
  body: string;
  createdAt: Date;
}

/** Everything a preparation needs to decide whether to draft, and what to draft from. */
export interface ConversationReplyMaterial {
  threadId: string;
  personId: string;
  /** The chat's company; null only when the organization name cannot be read. */
  companyName: string | null;
  /** What the chat is about now: a job (its title, null once the job is gone), the agreed terms, or nothing. */
  topic: { kind: "job"; jobTitle: string | null } | { kind: "agreement" } | null;
  /** The sharing-end clock closed the room — nothing is drafted for a read-only record. */
  closed: boolean;
  /** The person passed on the chat's current topic — the room shows no reply box. */
  passed: boolean;
  /** The chat's newest message and whose it is; null on an empty chat. */
  latestMessage: { id: string; speaker: ConversationReplySpeaker } | null;
  /** A draft already stands for {@link latestMessage}. */
  draftStands: boolean;
  /**
   * The company's latest {@link CONVERSATION_INBOUND_CONTEXT_LIMIT} messages
   * and everything the person's side said after the oldest of them, oldest
   * first — so a draft never repeats what the person already answered.
   */
  window: ConversationReplyWindowMessage[];
  /**
   * The company's messages the person's side has not replied to yet: those of
   * {@link window} that follow the person's side's last message (all of the
   * window's company messages when the person's side never spoke), oldest
   * first — each with its id, so a reading of them can name the message.
   */
  unreplied: ConversationUnrepliedMessage[];
}

/** One company-side message nothing of the person's side follows. */
interface ConversationUnrepliedMessage {
  id: string;
  /** The message body, cut at {@link CONVERSATION_REPLY_MESSAGE_MAX_LENGTH}. */
  body: string;
  createdAt: Date;
}

const cut = (body: string): string =>
  body.length > CONVERSATION_REPLY_MESSAGE_MAX_LENGTH
    ? body.slice(0, CONVERSATION_REPLY_MESSAGE_MAX_LENGTH)
    : body;

/**
 * The chat as a preparation reads it, through the person's OWN candidate
 * participation (`getConversationForPerson`'s gate): a missing, foreign or
 * garbage-id chat, and a person who is gone, are one indistinguishable `null`.
 */
export async function readConversationReplyMaterial(
  db: AnyDb,
  input: { personId: string; threadId: string },
): Promise<ConversationReplyMaterial | null> {
  const detail = await getConversationForPerson(db, input);
  if (detail === null) return null;
  const spoken = detail.messages.map((message) => {
    const speaker: ConversationReplySpeaker =
      message.senderPersonId === input.personId ? "person" : "company";
    return { id: message.id, speaker, body: message.body, createdAt: message.createdAt };
  });
  const companyIndexes = spoken.flatMap((message, index) =>
    message.speaker === "company" ? [index] : [],
  );
  const from = companyIndexes.slice(-CONVERSATION_INBOUND_CONTEXT_LIMIT)[0];
  const latest = spoken[spoken.length - 1];
  const lastPersonIndex = spoken.map((message) => message.speaker).lastIndexOf("person");
  const standing =
    latest === undefined
      ? null
      : await getConversationReplyDraft(db, { personId: input.personId, threadId: input.threadId });
  return {
    threadId: detail.threadId,
    personId: input.personId,
    companyName: detail.companyName,
    topic:
      detail.topic === null
        ? null
        : detail.topic.kind === "agreement"
          ? { kind: "agreement" }
          : { kind: "job", jobTitle: detail.topic.jobTitle },
    closed: detail.closedAt !== null,
    passed: conversationTriageState(detail.triage.mine) === "passed",
    latestMessage: latest === undefined ? null : { id: latest.id, speaker: latest.speaker },
    draftStands: standing !== null,
    window:
      from === undefined
        ? []
        : spoken.slice(from).map((message) => ({
            speaker: message.speaker,
            body: cut(message.body),
            createdAt: message.createdAt,
          })),
    unreplied:
      from === undefined
        ? []
        : spoken.slice(Math.max(from, lastPersonIndex + 1)).map((message) => ({
            id: message.id,
            body: cut(message.body),
            createdAt: message.createdAt,
          })),
  };
}

/**
 * The chat's newest message id, in the messages' own total order. The outer
 * query must join `threads` on the same chat: the subquery takes the chat's
 * organization from it.
 */
const latestMessageId = (threadId: string) =>
  sql`(SELECT ${messages.id} FROM ${messages} WHERE ${messages.organizationId} = ${threads.organizationId} AND ${messages.threadId} = ${threadId} ORDER BY ${messages.createdAt} DESC, ${messages.id} DESC LIMIT 1)`;

/**
 * The standing draft's text, or `null`. Stands ⇔ the reader is the chat's
 * candidate-side participant, the chat is open, and the message the draft
 * answers is the chat's newest. Every other case — after the person's reply,
 * after the company's next message, a closed room, somebody else's chat, a
 * chat that does not exist — is the same `null`, so the read is no existence
 * oracle.
 */
export async function getConversationReplyDraft(
  db: AnyDb | Transaction,
  input: { personId: string; threadId: string },
): Promise<string | null> {
  if (!UUID_PATTERN.test(input.threadId) || !UUID_PATTERN.test(input.personId)) return null;
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ body: conversationReplyDrafts.body })
      .from(conversationReplyDrafts)
      .innerJoin(threads, eq(threads.id, conversationReplyDrafts.threadId))
      .innerJoin(
        threadParticipants,
        and(
          eq(threadParticipants.threadId, conversationReplyDrafts.threadId),
          eq(threadParticipants.personId, conversationReplyDrafts.personId),
          eq(threadParticipants.role, "candidate"),
        ),
      )
      .where(
        and(
          eq(conversationReplyDrafts.threadId, input.threadId),
          eq(conversationReplyDrafts.personId, input.personId),
          isNull(threads.closedAt),
          eq(conversationReplyDrafts.messageId, latestMessageId(input.threadId)),
        ),
      )
      .limit(1);
    return row?.body ?? null;
  });
}

export interface SetConversationReplyDraftInput {
  threadId: string;
  personId: string;
  /** The company-side message the draft answers. */
  messageId: string;
  body: string;
  /** The caller's clock at generation. */
  generatedAt: Date;
}

/**
 * Write the (chat, person) draft in place — the ONE writer. Writes only when
 * the person is the chat's candidate-side participant AND `messageId` is a
 * message of that chat somebody else sent (the company side); anything else
 * writes nothing and answers `false`. An empty body, or one longer than a
 * message may be, throws before the database is touched: the person may send a
 * draft exactly as it is, so it must be sendable as it is.
 */
export async function setConversationReplyDraft(
  db: AnyDb,
  input: SetConversationReplyDraftInput,
): Promise<boolean> {
  const body = input.body.trim();
  if (body === "" || body.length > MESSAGE_BODY_MAX_LENGTH) {
    throw new RangeError("a reply draft must be 1 to MESSAGE_BODY_MAX_LENGTH characters");
  }
  if (![input.threadId, input.personId, input.messageId].every((id) => UUID_PATTERN.test(id))) {
    return false;
  }
  return await withTransaction(db, async (tx) => {
    const [participant] = await tx
      .select({ id: threadParticipants.id })
      .from(threadParticipants)
      .where(
        and(
          eq(threadParticipants.threadId, input.threadId),
          eq(threadParticipants.personId, input.personId),
          eq(threadParticipants.role, "candidate"),
        ),
      )
      .limit(1);
    if (participant === undefined) return false;
    const [message] = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.id, input.messageId),
          eq(messages.threadId, input.threadId),
          ne(messages.senderPersonId, input.personId),
        ),
      )
      .limit(1);
    if (message === undefined) return false;
    await tx
      .insert(conversationReplyDrafts)
      .values({
        threadId: input.threadId,
        personId: input.personId,
        messageId: input.messageId,
        body,
        generatedAt: input.generatedAt,
      })
      .onConflictDoUpdate({
        target: [conversationReplyDrafts.threadId, conversationReplyDrafts.personId],
        set: { messageId: input.messageId, body, generatedAt: input.generatedAt },
      });
    return true;
  });
}
