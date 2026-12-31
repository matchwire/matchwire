import { type SQL, sql } from "drizzle-orm";
import type { Transaction } from "./transaction";

/**
 * Lock the person and company before job locks, consent locks and queue rows. Different
 * jobs can complete the same mutual relationship and race to open a chat. Take multiple
 * queue keys in the shared job order. A slot proposal starts with the seat row and
 * follows the same consent and queue order. Read the clock after waiting so timestamps
 * follow the writes. Nested calls reuse the transaction's conversation instant. Advance
 * it only for another topic change in the same transaction. Keep it in SQL because
 * JavaScript dates would discard submillisecond precision.
 */
export async function lockInterestPair(
  tx: Transaction,
  organizationId: string,
  personToken: string,
): Promise<SQL> {
  return await lockConversation(tx, pairKey(organizationId, personToken));
}

/**
 * The key of a pair's lock. Both halves are uuids, and a uuid compares
 * without case: the key is their one lower-case spelling, so a composer and
 * the writer it calls name the same lock — and the same instant — however the
 * caller wrote the id.
 */
function pairKey(organizationId: string, personToken: string): string {
  return `pair:${organizationId.toLowerCase()}:${personToken.toLowerCase()}`;
}

/**
 * Move the pair's conversation instant on, under the lock
 * {@link lockInterestPair} took: the database's clock read again, and never
 * the instant it stood at. Every value that call handed out reads the new
 * instant from here on. A transaction that turns the chat again — one
 * proposal that completes the pair on several jobs — calls it before the rows
 * of the later turn, so each row keeps the period of the topic it was written
 * on. Throws for a pair whose instant this transaction does not hold.
 */
export async function advanceConversationInstant(
  tx: Transaction,
  organizationId: string,
  personToken: string,
): Promise<void> {
  const key = pairKey(organizationId, personToken);
  const moved = await tx.execute(
    sql`SELECT set_config(
          ${INSTANT_SETTING},
          ${key} || '|' || GREATEST(clock_timestamp(), ${instantSql} + interval '1 microsecond')::text,
          true
        )
        WHERE split_part(coalesce(current_setting(${INSTANT_SETTING}, true), ''), '|', 1) = ${key}`,
  );
  if (moved.rows.length !== 1) throw new Error("the pair's lock is not held by this transaction");
}

/**
 * The one setting, local to the transaction, that holds the conversation
 * instant: the key it was read for and the clock, as `key|instant`. One name
 * for every pair, so a backend keeps one placeholder however many pairs it
 * has locked.
 */
const INSTANT_SETTING = "matchwire.conversation_instant";
const instantSql = sql`split_part(current_setting(${INSTANT_SETTING}), '|', 2)::timestamptz`;

/**
 * {@link lockInterestPair} by its key. The message writer names a chat whose
 * candidate seat is gone (the person closed their account) by the chat
 * itself — no pair is left to serialize with, and its lines still need an
 * instant. Every other caller goes through `lockInterestPair`.
 */
export async function lockConversation(tx: Transaction, key: string): Promise<SQL> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 42))`);
  // The first take of a key writes the clock; a later take of the same key
  // finds it and leaves it. A custom setting a finished transaction wrote
  // reads back as the empty string, never NULL. No writer takes two keys
  // and then writes for the first: a second key reads the clock again.
  await tx.execute(
    sql`SELECT set_config(${INSTANT_SETTING}, ${key} || '|' || clock_timestamp()::text, true)
        WHERE split_part(coalesce(current_setting(${INSTANT_SETTING}, true), ''), '|', 1) <> ${key}`,
  );
  return instantSql;
}
