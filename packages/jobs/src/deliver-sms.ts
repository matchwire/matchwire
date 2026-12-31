import {
  type AnyDb,
  createSmsSpendStore,
  loadSmsDeliveryAttempt,
  recordSmsAttemptOutcome,
  resolveNotificationSmsRecipient,
  withTransaction,
} from "@matchwire/db";
import {
  type DeliverSmsPayload,
  isNotificationPreferenceKind,
  isSmsNotificationKind,
  notificationPreferenceKindFor,
} from "@matchwire/schema";
import { isSmsConfigured, sendSms, type SmsEnv, type SmsSendResult } from "@matchwire/sms";
import { formatInterviewStartTime, resolveNotificationLocale } from "./notification-mail-catalog";
import { preferenceSkipReason } from "./notification-preference-recheck";
import { readEligibleSlotStart, slotSkipReason } from "./notification-slot-eligibility";
import { interviewReminderSms } from "./notification-sms-catalog";

/**
 * One SMS delivery attempt (`notifications:deliver_sms`) — the
 * `deliver-email.ts` band discipline (ADR-0106) over the `@matchwire/sms`
 * tap (ADR-0213):
 *
 * - **Render-at-send**: the queue payload carries ids only. The recipient's
 *   number, its contact-use declaration, the slot's state, and the locale
 *   are all re-read HERE, so erasure, demotion of the declaration, a
 *   preference flip, and a cancelled interview all apply up to the last
 *   instant. Any re-check miss is a fail-closed PERMANENT skip — recorded,
 *   never thrown (a crash-retry loop against a gone recipient sends
 *   nothing and burns the retry budget).
 * - **The tap's outcome contract maps onto the band directly**: `sent`
 *   records success; `refused` (unconfigured / invalid number / country /
 *   daily limit) and permanent `failed` are recorded and the job completes;
 *   transient driver trouble THROWS out of the tap, is recorded, and
 *   re-thrown so Graphile's exponential backoff owns the retry schedule —
 *   the last budgeted attempt converts to permanent.
 * - **No number and no body is stored**: `last_error` keeps transport/
 *   refusal metadata only.
 */

export interface DeliverSmsDeps {
  /** Send seam (tests) — defaults to the tap's own `sendSms`. */
  send?: typeof sendSms;
  env?: SmsEnv;
  /** Graphile's 1-based attempt counter (`helpers.job.attempts`). */
  attempt: number;
  maxAttempts: number;
}

export async function deliverSms(
  db: AnyDb,
  payload: DeliverSmsPayload,
  deps: DeliverSmsDeps,
): Promise<void> {
  const env = deps.env ?? process.env;
  const send = deps.send ?? sendSms;

  const attempt = await loadSmsDeliveryAttempt(db, payload.smsDeliveryId);
  // Row gone, or already delivered: idempotent no-op.
  if (attempt === null || attempt.delivery.deliveredAt !== null) return;

  // Config re-check at execution time: a tap unset since enqueue is a
  // fail-closed permanent skip (never a crash-retry loop against nothing).
  if (!isSmsConfigured(env)) {
    await recordSmsAttemptOutcome(db, payload.smsDeliveryId, {
      kind: "permanent",
      error: "sms tap not configured at send time",
    });
    return;
  }
  const kind = attempt.event.kind;
  const row = notificationPreferenceKindFor(kind);
  if (!isNotificationPreferenceKind(row) || !isSmsNotificationKind(row)) {
    // Structurally unreachable (participates gates the canon) — fail closed
    // rather than invent a text for a kind SMS does not serve.
    await recordSmsAttemptOutcome(db, payload.smsDeliveryId, {
      kind: "permanent",
      error: `kind ${kind} has no sms copy`,
    });
    return;
  }

  // Render-at-send: re-resolve the recipient and the slot NOW, in one
  // transaction. Erased person, removed number, demoted contact-use
  // declaration, a reminder the person has turned off for SMS, or a slot the
  // shared send-time re-read no longer finds eligible ⇒ fail-closed permanent
  // skip, no throw. The in_app row stays — only the outbound leg re-checks.
  const { recipient, preferenceSkip, startsAt } = await withTransaction(db, async (tx) => {
    const resolved = await resolveNotificationSmsRecipient(tx, attempt.event.recipientToken);
    if (resolved === null) return { recipient: null, preferenceSkip: null, startsAt: null };
    const off = await preferenceSkipReason(tx, resolved.personId, row, "sms");
    if (off !== null) return { recipient: resolved, preferenceSkip: off, startsAt: null };
    return {
      recipient: resolved,
      preferenceSkip: null,
      startsAt: await readEligibleSlotStart(tx, "interview_reminder", attempt.event.dedupeKey),
    };
  });
  if (recipient === null) {
    await recordSmsAttemptOutcome(db, payload.smsDeliveryId, {
      kind: "permanent",
      error: "recipient has no contact-use number at send time",
    });
    return;
  }
  if (preferenceSkip !== null) {
    await recordSmsAttemptOutcome(db, payload.smsDeliveryId, {
      kind: "permanent",
      error: preferenceSkip,
    });
    return;
  }
  if (startsAt === null) {
    await recordSmsAttemptOutcome(db, payload.smsDeliveryId, {
      kind: "permanent",
      error: slotSkipReason("interview_reminder"),
    });
    return;
  }

  const locale = resolveNotificationLocale(recipient.locale);
  const body = interviewReminderSms(
    formatInterviewStartTime(startsAt, recipient.timeZone, locale),
    locale,
  );

  let result: SmsSendResult;
  try {
    result = await send(
      { to: recipient.phone, body, purpose: "reminder", personId: recipient.personId },
      { store: createSmsSpendStore(db), env },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "sms send failed";
    if (deps.attempt < deps.maxAttempts) {
      // Record, then THROW: Graphile's exponential backoff owns the retry
      // schedule (never a hand-rolled scheduler — ADR-0106).
      await recordSmsAttemptOutcome(db, payload.smsDeliveryId, {
        kind: "transient",
        error: message,
      });
      throw new Error(`transient sms delivery failure: ${message}`);
    }
    // The retry budget is exhausted: recorded, job completes.
    await recordSmsAttemptOutcome(db, payload.smsDeliveryId, {
      kind: "permanent",
      error: message,
    });
    return;
  }

  if (result.status === "sent") {
    // The provider's message id is the correlation key the delivery-status
    // callback writes by; the log driver has none.
    await recordSmsAttemptOutcome(db, payload.smsDeliveryId, {
      kind: "succeeded",
      ...(result.providerMessageId !== undefined && {
        providerMessageId: result.providerMessageId,
      }),
    });
    return;
  }
  // Refusals (daily limit, country, invalid number) and permanent driver
  // failures RETURN from the tap: recorded, job completes — Graphile never
  // retries what cannot change by waiting.
  await recordSmsAttemptOutcome(db, payload.smsDeliveryId, {
    kind: "permanent",
    error: result.status === "refused" ? `refused: ${result.reason}` : `failed: ${result.detail}`,
  });
}
