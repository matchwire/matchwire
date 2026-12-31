import {
  resolveInterestState,
  type UnansweredQuestionSectionId,
  unansweredQuestionSectionSchema,
} from "@matchwire/schema";
import { and, asc, eq, inArray, isNotNull, isNull, ne, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { conversationTriageState } from "./conversation-triage";
import { UUID_PATTERN } from "./ids";
import { toInterestEvent } from "./interest-events";
import {
  candidateRefusals,
  conversationAskedFacts,
  type Interest,
  interests,
  messages,
  organizations,
  persons,
  threadParticipants,
  threads,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The asked-fact seam — the ONE writer and the one reader of
 * `conversation_asked_facts` (registered in `CHOKE_WRITE_PROTECTION`,
 * ADR-0101): "this company-side message asks the person for the fact this
 * profile section holds".
 *
 * A row is ids and a section, never the question's words. Whether an ask
 * STANDS is decided at READ time ({@link listStandingConversationAskedFacts}):
 * the person's side has sent nothing after the asking message, the chat is
 * open, the person has not passed on the chat's current topic, and the person
 * has not refused the company. A reply by the person or their agent, the
 * room's closure, a pass or a refusal each make the row unreadable without any
 * delete; a further company message changes nothing. Whether the section is
 * still EMPTY is the suggestion read's half, not this module's.
 *
 * The rows are their owner's alone: the only read is keyed on the person's own
 * candidate-side participation, and no company-side read joins the table.
 */

/** One (message, section) pair a detection seated. */
export interface ConversationAskedFact {
  /** The company-side message that asks. */
  messageId: string;
  /** The profile section holding the asked fact. */
  sectionId: UnansweredQuestionSectionId;
}

export interface RecordConversationAskedFactsInput {
  threadId: string;
  personId: string;
  asked: readonly ConversationAskedFact[];
  /** The caller's clock at detection. */
  recordedAt: Date;
}

/**
 * Record the asks — the ONE writer. Additive: a (person, message, section)
 * already recorded is left as it is, and nothing is ever removed, so a re-read
 * of the chat never drops an ask an earlier read found. Writes only when the
 * person is the chat's candidate-side participant; of the pairs handed in,
 * only those whose message is a message of THAT chat somebody else sent (the
 * company side) and whose section is in the vocabulary are written. Answers
 * how many rows were added.
 */
export async function recordConversationAskedFacts(
  db: AnyDb,
  input: RecordConversationAskedFactsInput,
): Promise<number> {
  if (!UUID_PATTERN.test(input.threadId) || !UUID_PATTERN.test(input.personId)) return 0;
  const asked = input.asked.filter(
    (fact) =>
      UUID_PATTERN.test(fact.messageId) &&
      unansweredQuestionSectionSchema.safeParse(fact.sectionId).success,
  );
  if (asked.length === 0) return 0;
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
    if (participant === undefined) return 0;
    const companyMessages = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          inArray(messages.id, [...new Set(asked.map((fact) => fact.messageId))]),
          eq(messages.threadId, input.threadId),
          ne(messages.senderPersonId, input.personId),
        ),
      );
    const companyMessageIds = new Set(companyMessages.map((message) => message.id));
    const values = asked
      .filter((fact) => companyMessageIds.has(fact.messageId))
      .map((fact) => ({
        threadId: input.threadId,
        personId: input.personId,
        messageId: fact.messageId,
        sectionId: fact.sectionId,
        recordedAt: input.recordedAt,
      }));
    if (values.length === 0) return 0;
    const inserted = await tx
      .insert(conversationAskedFacts)
      .values(values)
      .onConflictDoNothing({
        target: [
          conversationAskedFacts.personId,
          conversationAskedFacts.messageId,
          conversationAskedFacts.sectionId,
        ],
      })
      .returning({ id: conversationAskedFacts.id });
    return inserted.length;
  });
}

/** One standing ask, as the suggestion read folds it. */
export interface StandingConversationAskedFact {
  threadId: string;
  messageId: string;
  sectionId: UnansweredQuestionSectionId;
  /** When the company sent the asking message. */
  askedAt: Date;
}

/**
 * The person's standing asks, newest asking message first. Stands ⇔ the reader
 * is the chat's candidate-side participant, the chat is open, no message of
 * the person's side (their own hand or their agent's — both send as the
 * person) follows the asking message in the messages' own total order, the
 * person has not passed on the chat's current topic (such a room shows no
 * reply box — an ask nobody can answer raises no card), and the person has not
 * refused the company (the rule the posting-sourced facts follow). An unknown
 * or erased person reads as `[]` — no existence oracle.
 */
export async function listStandingConversationAskedFacts(
  db: AnyDb | Transaction,
  input: { personId: string },
): Promise<StandingConversationAskedFact[]> {
  if (!UUID_PATTERN.test(input.personId)) return [];
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) return [];

    const later = alias(messages, "later_messages");
    const askedFactRows = await tx
      .select({
        threadId: conversationAskedFacts.threadId,
        messageId: conversationAskedFacts.messageId,
        sectionId: conversationAskedFacts.sectionId,
        askedAt: messages.createdAt,
        organizationId: threads.organizationId,
        subjectKind: threads.subjectKind,
        subjectRef: threads.subjectRef,
      })
      .from(conversationAskedFacts)
      .innerJoin(messages, eq(messages.id, conversationAskedFacts.messageId))
      .innerJoin(threads, eq(threads.id, conversationAskedFacts.threadId))
      .innerJoin(
        threadParticipants,
        and(
          eq(threadParticipants.threadId, conversationAskedFacts.threadId),
          eq(threadParticipants.personId, conversationAskedFacts.personId),
          eq(threadParticipants.role, "candidate"),
        ),
      )
      .where(
        and(
          eq(conversationAskedFacts.personId, input.personId),
          isNull(threads.closedAt),
          notExists(
            tx
              .select({ id: later.id })
              .from(later)
              .where(
                and(
                  eq(later.threadId, conversationAskedFacts.threadId),
                  eq(later.senderPersonId, input.personId),
                  sql`(${later.createdAt}, ${later.id}) > (${messages.createdAt}, ${messages.id})`,
                ),
              ),
          ),
        ),
      )
      .orderBy(
        sql`${messages.createdAt} DESC`,
        sql`${messages.id} DESC`,
        asc(conversationAskedFacts.sectionId),
      );
    if (askedFactRows.length === 0) return [];

    // The person's own refusals park every ask of the refused company — BOUND
    // rows only, the rule the posting-sourced facts follow.
    const refusalRows = await tx
      .select({ refusedOrgId: candidateRefusals.refusedOrgId })
      .from(candidateRefusals)
      .where(
        and(
          eq(candidateRefusals.personId, input.personId),
          isNotNull(candidateRefusals.refusedOrgId),
          isNull(candidateRefusals.revokedAt),
        ),
      );
    const refusedOrgIds = new Set(refusalRows.map((row) => row.refusedOrgId));

    // Passed ⇔ the person's own strong verb on the chat's CURRENT job topic is
    // anything but `interested` — the inbox's own fold (`conversationTriageState`).
    // A chat whose topic is no job has no pair to pass on.
    const jobIds = [
      ...new Set(
        askedFactRows.flatMap((row) =>
          row.subjectKind === "job" && row.subjectRef !== null ? [row.subjectRef] : [],
        ),
      ),
    ];
    const interestRows =
      jobIds.length === 0
        ? []
        : await tx
            .select()
            .from(interests)
            .where(
              and(eq(interests.personToken, person.subjectToken), inArray(interests.jobId, jobIds)),
            );
    const interestsByJob = new Map<string, Interest[]>();
    for (const row of interestRows) {
      interestsByJob.set(row.jobId, [...(interestsByJob.get(row.jobId) ?? []), row]);
    }
    const passedJobIds = new Set(
      jobIds.filter((jobId) => {
        const pairInterestEvents = (interestsByJob.get(jobId) ?? []).map(toInterestEvent);
        const mine = resolveInterestState(pairInterestEvents).personToJob.strong;
        return (
          conversationTriageState(mine === undefined ? {} : { strong: mine.kind }) === "passed"
        );
      }),
    );

    return askedFactRows
      .filter(
        (row) =>
          !refusedOrgIds.has(row.organizationId) &&
          !(
            row.subjectKind === "job" &&
            row.subjectRef !== null &&
            passedJobIds.has(row.subjectRef)
          ),
      )
      .map((row) => ({
        threadId: row.threadId,
        messageId: row.messageId,
        sectionId: row.sectionId,
        askedAt: row.askedAt,
      }));
  });
}

/**
 * The company's name per chat, for the chats the person is in on the
 * candidate side — what the asked-fact card names ("{company} asked …"). Read
 * from the chat's OWN organization, so a chat about the agreed terms (no job)
 * names its company like any other. A chat that is not the person's, does not
 * exist, or a garbage id is simply absent from the answer — no existence
 * oracle.
 */
export async function getConversationCompanyNamesForPerson(
  db: AnyDb | Transaction,
  input: { personId: string; threadIds: readonly string[] },
): Promise<Record<string, string>> {
  const threadIds = [...new Set(input.threadIds)].filter((id) => UUID_PATTERN.test(id));
  if (!UUID_PATTERN.test(input.personId) || threadIds.length === 0) return {};
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({ threadId: threads.id, companyName: organizations.name })
      .from(threads)
      .innerJoin(organizations, eq(organizations.id, threads.organizationId))
      .innerJoin(
        threadParticipants,
        and(
          eq(threadParticipants.threadId, threads.id),
          eq(threadParticipants.personId, input.personId),
          eq(threadParticipants.role, "candidate"),
        ),
      )
      .where(inArray(threads.id, threadIds));
    return Object.fromEntries(rows.map((row) => [row.threadId, row.companyName]));
  });
}
