import {
  DELETE_SMS_RECORD_DELAY_SECONDS,
  DELETE_SMS_RECORD_MAX_ATTEMPTS,
  DELETE_SMS_RECORD_TASK,
} from "@matchwire/schema";
import {
  SMS_PROVIDER_STATUSES,
  type SmsProviderStatus,
  smsProviderStatusRank,
} from "@matchwire/sms";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { enqueueJobInTx } from "./queue";
import {
  type NotificationDelivery,
  notificationDeliveries,
  smsCodeSends,
  smsDeliveries,
  type SmsDeliveryRow,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * SMS delivery-attempt state follows the `email-delivery.ts` shape verbatim.
 * It is the database half of the `notifications:deliver_sms` worker: the
 * worker does the send (re-resolve/render/send/classify) and calls THESE
 * choke points for every read/write, so `sms_deliveries` attempt state lives
 * behind an owned module (`CHOKE_WRITE_PROTECTION`), never raw table writes
 * in the jobs package. A dead recipient is absorbed by `participates` and
 * the send-time fail-closed skip. The provider's own verdict on the message
 * — the delivery-status callback — lands through
 * `recordSmsProviderStatus`, the receiver's ONE write, keyed by the
 * `provider_message_id` the accepted send left behind — and the same write
 * reaches `sms_code_sends`, the verification / two-factor receipts
 * (`sms-code-sends.ts`), which carry the same four provider columns.
 */

/** Everything one SMS attempt needs, loaded by the attempt row's own ref. */
export interface SmsDeliveryAttemptContext {
  delivery: SmsDeliveryRow;
  /** The capture row being delivered (kind/recipient/subject — no body BY DESIGN). */
  event: NotificationDelivery;
}

/**
 * Load one attempt's full context, or `null` when the row is gone. A
 * delivery already `delivered_at` is returned as-is — the worker treats it
 * as an idempotent no-op.
 */
export async function loadSmsDeliveryAttempt(
  db: AnyDb,
  smsDeliveryId: string,
): Promise<SmsDeliveryAttemptContext | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ delivery: smsDeliveries, event: notificationDeliveries })
      .from(smsDeliveries)
      .innerJoin(
        notificationDeliveries,
        eq(notificationDeliveries.id, smsDeliveries.notificationDeliveryId),
      )
      .where(eq(smsDeliveries.id, smsDeliveryId))
      .limit(1);
    return row ?? null;
  });
}

/** What one send attempt concluded — the worker's classification (ADR-0106). */
export type SmsAttemptOutcome =
  /** The tap accepted the message; `providerMessageId` is the provider's id when the driver has one. */
  | { kind: "succeeded"; providerMessageId?: string }
  /** Transient driver trouble with retries left: recorded, then the job re-throws. */
  | { kind: "transient"; error: string }
  /** A tap refusal, permanent driver failure, exhausted retries, or a fail-closed send-time skip. */
  | { kind: "permanent"; error: string };

/** `last_error` is transport metadata, truncated — numbers/bodies are never stored. */
const LAST_ERROR_MAX_LENGTH = 500;

/**
 * Phone-number shapes inside transport/refusal text. A provider error can
 * echo the destination number back (Twilio's 21408/21614 quote the "To"
 * value), and this table is classified `no_person_data` — rows outlive
 * erasure — so the choke masks every such shape BEFORE storage rather than
 * trusting upstream messages to stay number-free.
 */
const PHONE_NUMBER_PATTERN = /\+[\d\s().-]{5,18}\d/g;

/**
 * Record one attempt's outcome: bumps `attempts`, sets `delivered_at` (and
 * the provider's message id, the callback's correlation key) on success,
 * and keeps the truncated transport error otherwise.
 */
export async function recordSmsAttemptOutcome(
  db: AnyDb,
  smsDeliveryId: string,
  outcome: SmsAttemptOutcome,
): Promise<void> {
  await withTransaction(db, async (tx) => {
    const now = new Date();
    const [updated] = await tx
      .update(smsDeliveries)
      .set({
        attempts: sql`${smsDeliveries.attempts} + 1`,
        ...(outcome.kind === "succeeded"
          ? {
              deliveredAt: now,
              lastError: null,
              ...(outcome.providerMessageId !== undefined && {
                providerMessageId: outcome.providerMessageId,
              }),
            }
          : {
              lastError: outcome.error
                .replace(PHONE_NUMBER_PATTERN, "[number]")
                .slice(0, LAST_ERROR_MAX_LENGTH),
            }),
        updatedAt: now,
      })
      .where(eq(smsDeliveries.id, smsDeliveryId))
      .returning({ id: smsDeliveries.id });
    if (updated === undefined) {
      throw new RangeError("no such sms delivery");
    }
  });
}

/**
 * Ask for the deletion of every record the SMS provider holds of the messages
 * this person was sent. `deletePerson` and the candidate account's closing call
 * it in their own transaction, BEFORE they delete the rows that hold the ids:
 * the provider's message id is the only way to reach one record, so an id lost
 * here leaves its record where it is.
 *
 * - The ids come from this person's rows alone: the attempts whose notification
 *   carries their `subject_token`, on whatever channel that notification was
 *   captured, and the code sends under their `person_id`.
 * - Each id becomes one `sms:delete_provider_record` job in this transaction,
 *   so the request commits or rolls back with the erasure. The provider is not
 *   called here: it refuses to delete a message it is still processing, and an
 *   erasure never waits on it.
 * - The attempt rows outlive the person, so their ids are set to NULL once they
 *   are read: an id opens a record that shows the number and the body. The
 *   attempt state and the carrier's verdict stay. A status callback that
 *   arrives later finds no row (`unknown`).
 */
export async function enqueueSmsRecordDeletions(
  tx: Transaction,
  person: { personId: string; subjectToken: string },
): Promise<void> {
  const deliveries = await tx
    .select({ id: smsDeliveries.id, providerMessageId: smsDeliveries.providerMessageId })
    .from(smsDeliveries)
    .where(
      and(
        isNotNull(smsDeliveries.providerMessageId),
        inArray(
          smsDeliveries.notificationDeliveryId,
          tx
            .select({ id: notificationDeliveries.id })
            .from(notificationDeliveries)
            .where(eq(notificationDeliveries.recipientToken, person.subjectToken)),
        ),
      ),
    )
    .for("update");
  const codeSends = await tx
    .select({ providerMessageId: smsCodeSends.providerMessageId })
    .from(smsCodeSends)
    .where(eq(smsCodeSends.personId, person.personId));

  const runAt = new Date(Date.now() + DELETE_SMS_RECORD_DELAY_SECONDS * 1000);
  for (const { providerMessageId } of [...deliveries, ...codeSends]) {
    await enqueueJobInTx(
      tx,
      DELETE_SMS_RECORD_TASK,
      { providerMessageId },
      { maxAttempts: DELETE_SMS_RECORD_MAX_ATTEMPTS, runAt },
    );
  }
  if (deliveries.length > 0) {
    await tx
      .update(smsDeliveries)
      .set({ providerMessageId: null, updatedAt: new Date() })
      .where(
        inArray(
          smsDeliveries.id,
          deliveries.map((row) => row.id),
        ),
      );
  }
}

/** What the callback receiver learns from one status write. */
export type SmsProviderStatusOutcome =
  /** The row moved up to this status. */
  | { applied: true }
  /** No row carries this provider message id: a send this ledger never recorded, or one whose recipient has been erased or has closed their candidate account. */
  | { applied: false; reason: "unknown" }
  /** The row already holds this rank or a higher one — duplicate, out-of-order, or a second terminal state. */
  | { applied: false; reason: "stale" };

export interface RecordSmsProviderStatusInput {
  providerMessageId: string;
  status: SmsProviderStatus;
  /** The provider's error code; stored only beside a terminal failure. */
  errorCode?: number;
  /** When the callback was received. */
  at: Date;
}

/** The two ledgers the receiver's write reaches — the same four provider columns on each. */
type ProviderStatusLedger = typeof smsDeliveries | typeof smsCodeSends;

/**
 * The rank of the stored `provider_status`, in SQL, from the one ranking
 * `@matchwire/sms` owns — NULL (no callback yet) ranks 0, below everything.
 */
function storedProviderStatusRank(ledger: ProviderStatusLedger) {
  const arms = SMS_PROVIDER_STATUSES.map(
    (status) => sql`WHEN ${status} THEN ${smsProviderStatusRank(status)}`,
  );
  return sql`CASE ${ledger.providerStatus} ${sql.join(arms, sql` `)} ELSE 0 END`;
}

/**
 * ONE ledger's monotone UPDATE arm: the row keyed by the sid moves only
 * when the incoming status outranks the stored one, and only then does the
 * SET below run. Folded once and applied to each ledger, so the ranking,
 * the terminal-failure rule for `provider_error_code` and the column set
 * have a single home.
 */
function monotoneProviderStatusUpdate(
  ledger: ProviderStatusLedger,
  input: RecordSmsProviderStatusInput,
) {
  const isTerminalFailure = input.status === "failed" || input.status === "undelivered";
  const errorCode = isTerminalFailure ? (input.errorCode ?? null) : null;
  return sql`UPDATE ${ledger} SET
      ${sql.identifier(ledger.providerStatus.name)} = ${input.status},
      ${sql.identifier(ledger.providerErrorCode.name)} = ${errorCode},
      ${sql.identifier(ledger.providerStatusAt.name)} = ${input.at},
      ${sql.identifier(ledger.updatedAt.name)} = now()
    WHERE ${ledger.providerMessageId} = ${input.providerMessageId}
      AND ${storedProviderStatusRank(ledger)} < ${smsProviderStatusRank(input.status)}
    RETURNING 1`;
}

/**
 * Apply a provider update only when its status outranks the stored one. Callbacks can
 * arrive twice or out of order. Check both message ledgers because each ID belongs to
 * exactly one. Leave send attempts and acceptance timestamps to the worker.
 */
export async function recordSmsProviderStatus(
  db: AnyDb,
  input: RecordSmsProviderStatusInput,
): Promise<SmsProviderStatusOutcome> {
  return await withTransaction(db, async (tx) => {
    const applied = await tx.execute<{ applied: boolean }>(sql`WITH
        d AS (${monotoneProviderStatusUpdate(smsDeliveries, input)}),
        c AS (${monotoneProviderStatusUpdate(smsCodeSends, input)})
      SELECT (EXISTS (SELECT 1 FROM d) OR EXISTS (SELECT 1 FROM c)) AS applied`);
    if (applied.rows[0]?.applied === true) {
      return { applied: true };
    }
    const known = await tx.execute<{ known: boolean }>(sql`SELECT (
        EXISTS (SELECT 1 FROM ${smsDeliveries} WHERE ${smsDeliveries.providerMessageId} = ${input.providerMessageId})
        OR EXISTS (SELECT 1 FROM ${smsCodeSends} WHERE ${smsCodeSends.providerMessageId} = ${input.providerMessageId})
      ) AS known`);
    return known.rows[0]?.known === true
      ? { applied: false, reason: "stale" }
      : { applied: false, reason: "unknown" };
  });
}
