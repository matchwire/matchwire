import { eq, inArray, sql } from "drizzle-orm";
import {
  type EmailDeliveryRow,
  emailDeliveries,
  type NotificationDelivery,
  notificationDeliveries,
} from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * Email delivery-attempt state follows the `person-webhook-delivery.ts` shape. It is
 * the database half of the `notifications:deliver_email` worker: the
 * worker does SMTP (resolve/render/send/classify) and calls THESE choke
 * points for every read/write, so `email_deliveries` attempt state lives
 * behind an owned module (`CHOKE_WRITE_PROTECTION`), never raw table writes
 * in the jobs package. There is no endpoint/breaker half: a dead recipient
 * is absorbed by `participates` and the send-time fail-closed skip, not by
 * a counter (no registration exists to disable).
 */

/** Everything one email attempt needs, loaded by row id. */
export interface EmailDeliveryAttemptContext {
  delivery: EmailDeliveryRow;
  /** The capture row being delivered (kind/recipient/subject — no body BY DESIGN). */
  event: NotificationDelivery;
}

/**
 * Load one attempt's full context, or `null` when the row is gone. A
 * delivery already `delivered_at` is returned as-is — the worker treats it
 * as an idempotent no-op.
 */
export async function loadEmailDeliveryAttempt(
  db: AnyDb,
  emailDeliveryId: string,
): Promise<EmailDeliveryAttemptContext | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ delivery: emailDeliveries, event: notificationDeliveries })
      .from(emailDeliveries)
      .innerJoin(
        notificationDeliveries,
        eq(notificationDeliveries.id, emailDeliveries.notificationDeliveryId),
      )
      .where(eq(emailDeliveries.id, emailDeliveryId))
      .limit(1);
    return row ?? null;
  });
}

/** What one SMTP attempt concluded — the worker's classification. */
export type EmailAttemptOutcome =
  /**
   * The transport accepted the mail. `messageId` and `response` are what the
   * transport reported for it, as received: this choke shapes them for the row.
   */
  | { kind: "succeeded"; messageId?: string; response?: string }
  /** Connection/4xx SMTP error with retries left: recorded, then the job re-throws. */
  | { kind: "transient"; error: string }
  /** Permanent 5xx SMTP refusal, exhausted retries, or a fail-closed send-time skip. */
  | { kind: "permanent"; error: string };

/** `last_error` is transport metadata, truncated — addresses/bodies are never stored. */
const LAST_ERROR_MAX_LENGTH = 500;

/**
 * Email-address shapes inside transport/refusal text. nodemailer appends the
 * SMTP response to the error message, and a RCPT TO refusal often quotes the
 * recipient (`550 5.1.1 <someone@example.com>: Recipient address rejected`).
 * This table is classified `no_person_data` — rows outlive erasure — so the
 * choke masks every such shape BEFORE storage rather than trusting upstream
 * messages to stay address-free. A domain part needs a dot only so that an
 * incidental `@` (`interview_reminder@2`) is not swallowed; anything closer to
 * an address is masked, since a false negative survives erasure. The lookbehind
 * lets a match start only where a run of address characters starts: a start
 * further in could not match either, and trying each one makes the time grow
 * with the square of the run's length.
 */
const EMAIL_ADDRESS_PATTERN =
  /(?<![^\s<>()[\]:;,"@])[^\s<>()[\]:;,"@]+@[^\s<>()[\]:;,"@]+\.[^\s<>()[\]:;,"@]+/g;

/**
 * Replace every email-address shape in transport text with `[email]`: the one
 * rule for SMTP text that is kept or thrown on — the delivery row's
 * `last_error` and `smtp_response` here, the error a notification mail's failed
 * attempt throws to the queue, the reply the web server writes to stdout when
 * an auth mail is accepted, and the `cause` of a failed auth mail's error.
 */
export function maskEmailAddresses(text: string): string {
  return text.replace(EMAIL_ADDRESS_PATTERN, "[email]");
}

/** `message_id` and `smtp_response` are one line each, truncated. */
const RECEIPT_MAX_LENGTH = 200;

/**
 * One receipt value as the row keeps it: line breaks and control characters
 * become a space, the ends are trimmed, and the text is cut. `undefined` and a
 * value that shapes to nothing are NULL.
 */
function receiptColumn(value: string | undefined): string | null {
  if (value === undefined) return null;
  const shaped = value
    .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
    .trim()
    .slice(0, RECEIPT_MAX_LENGTH);
  return shaped === "" ? null : shaped;
}

/**
 * Record one attempt's outcome: bumps `attempts`; on success sets
 * `delivered_at` and keeps the transport's receipt — the Message-ID as it is
 * (the sender's own id, which masking would erase), the reply masked BEFORE it
 * is cut, so an address across the cut cannot survive; otherwise keeps the
 * truncated transport error.
 */
export async function recordEmailAttemptOutcome(
  db: AnyDb,
  emailDeliveryId: string,
  outcome: EmailAttemptOutcome,
): Promise<void> {
  await withTransaction(db, async (tx) => {
    const now = new Date();
    const [updated] = await tx
      .update(emailDeliveries)
      .set({
        attempts: sql`${emailDeliveries.attempts} + 1`,
        ...(outcome.kind === "succeeded"
          ? {
              deliveredAt: now,
              lastError: null,
              messageId: receiptColumn(outcome.messageId),
              smtpResponse: receiptColumn(
                outcome.response === undefined ? undefined : maskEmailAddresses(outcome.response),
              ),
            }
          : {
              lastError: maskEmailAddresses(outcome.error).slice(0, LAST_ERROR_MAX_LENGTH),
            }),
        updatedAt: now,
      })
      .where(eq(emailDeliveries.id, emailDeliveryId))
      .returning({ id: emailDeliveries.id });
    if (updated === undefined) {
      throw new RangeError("no such email delivery");
    }
  });
}

/**
 * Erasure sweep edge: `deletePerson` calls this before it destroys the person's
 * `subject_token`. The attempt rows outlive the person, and the Message-ID and
 * the reply each name one entry in the mail service's own log, which shows the
 * address — so both go, and `attempts`, `last_error` and `delivered_at` stay.
 * The rows are found by recipient alone: the message digest hangs its mail on
 * an `in_app` notification row, so a filter on the `email` channel misses it.
 */
export async function clearEmailReceiptsForRecipient(
  db: AnyDb,
  recipientToken: string,
): Promise<void> {
  await withTransaction(db, async (tx) => {
    await tx
      .update(emailDeliveries)
      .set({ messageId: null, smtpResponse: null, updatedAt: new Date() })
      .where(
        inArray(
          emailDeliveries.notificationDeliveryId,
          tx
            .select({ id: notificationDeliveries.id })
            .from(notificationDeliveries)
            .where(eq(notificationDeliveries.recipientToken, recipientToken)),
        ),
      );
  });
}
