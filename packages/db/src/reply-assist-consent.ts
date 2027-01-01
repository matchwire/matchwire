import { REPLY_ASSIST_NOTICE_VERSION, replyAssistNoticeVersionSchema } from "@matchwire/schema";
import { and, eq, isNull, type SQL, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { persons, replyAssistConsents } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The reply assistance consent choke point, the ONLY writer of
 * `reply_assist_consents` (ADR-0101, ADR-0281). matchwire sends a company's
 * messages in a person's chats to the model provider only while the person's
 * consent stands for the notice in force: the message seam asks before it
 * enqueues the preparation, the preparation asks again before it reads the
 * chat, and the reply box's own draft request asks before it generates.
 *
 * Consenting and stopping are the person's acts, on the screen or through
 * their connected AI (`set_reply_draft_setting`), and each surface shows or
 * returns the notice. The person id always comes from the session or from
 * the connection's own person.
 */

/** Why {@link grantReplyAssistConsent} refused. A refusal writes nothing. */
export type ReplyAssistConsentRefusalReason =
  /** The request names a notice other than the one in force: the consent would be to another text. */
  | "stale_notice"
  /** The person id resolves to no person (garbage and missing are one answer). */
  | "person_not_found";

export class ReplyAssistConsentRefusedError extends Error {
  override name = "ReplyAssistConsentRefusedError";
  constructor(readonly reason: ReplyAssistConsentRefusalReason) {
    super(`reply assistance consent refused: ${reason}`);
  }
}

const standing = (personId: string | SQL) =>
  and(eq(replyAssistConsents.personId, personId), isNull(replyAssistConsents.withdrawnAt));

/**
 * Whether the person's consent stands for the notice in force, as SQL over a
 * `persons.id` expression — the message seam reads it beside each candidate
 * participant, in the message's own transaction.
 */
export const replyAssistConsentStandsSql = (personId: SQL): SQL<boolean> =>
  sql<boolean>`EXISTS (SELECT 1 FROM ${replyAssistConsents} WHERE ${replyAssistConsents.personId} = ${personId} AND ${replyAssistConsents.withdrawnAt} IS NULL AND ${replyAssistConsents.noticeVersion} = ${REPLY_ASSIST_NOTICE_VERSION})`;

/** Whether the person's consent stands for the notice in force. A garbage or unknown id reads `false`. */
export async function hasReplyAssistConsent(
  db: AnyDb | Transaction,
  personId: string,
): Promise<boolean> {
  if (!UUID_PATTERN.test(personId)) return false;
  const [row] = await db
    .select({ id: replyAssistConsents.id })
    .from(replyAssistConsents)
    .where(
      and(standing(personId), eq(replyAssistConsents.noticeVersion, REPLY_ASSIST_NOTICE_VERSION)),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Record the person's consent to the notice they were told. Idempotent: a consent
 * that already stands for the notice in force is left as it is. A standing
 * consent to an earlier notice is stopped and the new one appended, in one
 * transaction. Refuses a notice other than the one in force.
 */
export async function grantReplyAssistConsent(
  db: AnyDb,
  input: { personId: string; noticeVersion: string },
): Promise<void> {
  const noticeVersion = replyAssistNoticeVersionSchema.safeParse(input.noticeVersion);
  if (!noticeVersion.success || noticeVersion.data !== REPLY_ASSIST_NOTICE_VERSION) {
    throw new ReplyAssistConsentRefusedError("stale_notice");
  }
  if (!UUID_PATTERN.test(input.personId)) {
    throw new ReplyAssistConsentRefusedError("person_not_found");
  }
  await withTransaction(db, async (tx) => {
    // The person's row is locked first, so two consents of one person run in
    // turn and the second finds the first one's row standing.
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1)
      .for("update");
    if (person === undefined) throw new ReplyAssistConsentRefusedError("person_not_found");
    if (await hasReplyAssistConsent(tx, input.personId)) return;
    const now = new Date();
    await tx.update(replyAssistConsents).set({ withdrawnAt: now }).where(standing(input.personId));
    await tx
      .insert(replyAssistConsents)
      .values({ personId: input.personId, noticeVersion: noticeVersion.data, grantedAt: now });
  });
}

/**
 * Stop reply assistance for the person: the standing consent, to whichever
 * notice, is marked stopped. Idempotent: with nothing standing it writes
 * nothing. Returns whether a consent was stopped.
 */
export async function withdrawReplyAssistConsent(
  db: AnyDb,
  input: { personId: string },
): Promise<boolean> {
  if (!UUID_PATTERN.test(input.personId)) return false;
  const stopped = await db
    .update(replyAssistConsents)
    .set({ withdrawnAt: new Date() })
    .where(standing(input.personId))
    .returning({ id: replyAssistConsents.id });
  return stopped.length > 0;
}
