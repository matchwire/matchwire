import { eq, sql } from "drizzle-orm";
import {
  type NotificationDelivery,
  type PushDeliveryRow,
  type PushSubscriptionRow,
  pushDeliveries,
  notificationDeliveries,
  persons,
  pushSubscriptions,
} from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * Web Push delivery-attempt state follows the `person-webhook-delivery.ts` shape. It
 * is the database half of the `notifications:deliver_push` worker: the
 * worker does the protocol (render/sign/POST/classify) and calls THESE
 * choke points for every read/write. The `gone` outcome is the push
 * speciality: a 410/404 is a PROTOCOL-DEFINITIVE subscription death, so it
 * sets `disabled_at` immediately in the same transaction (no counter-based
 * breaker — the ADR-0106).
 */

/** Everything one push attempt needs, loaded by row id. */
export interface PushDeliveryAttemptContext {
  delivery: PushDeliveryRow;
  /** INCLUDES the endpoint + encryption keys — trusted worker-side use only. */
  subscription: PushSubscriptionRow;
  /** The capture row being delivered (kind/subject — no body BY DESIGN). */
  event: NotificationDelivery;
  /** Latest person setting, read with the attempt for send-time rendering. */
  recipientLocale: string;
}

/**
 * Load one attempt's full context, or `null` when the row is gone (a
 * removed subscription cascades its attempt rows — the job then no-ops).
 */
export async function loadPushDeliveryAttempt(
  db: AnyDb,
  pushDeliveryId: string,
): Promise<PushDeliveryAttemptContext | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({
        delivery: pushDeliveries,
        subscription: pushSubscriptions,
        event: notificationDeliveries,
        recipientLocale: persons.locale,
      })
      .from(pushDeliveries)
      .innerJoin(pushSubscriptions, eq(pushSubscriptions.id, pushDeliveries.pushSubscriptionId))
      .innerJoin(persons, eq(persons.id, pushSubscriptions.personId))
      .innerJoin(
        notificationDeliveries,
        eq(notificationDeliveries.id, pushDeliveries.notificationDeliveryId),
      )
      .where(eq(pushDeliveries.id, pushDeliveryId))
      .limit(1);
    return row ?? null;
  });
}

/** What one push attempt concluded — the worker's classification. */
export type PushAttemptOutcome =
  /** The push service accepted the message. */
  | { kind: "succeeded" }
  /** 5xx/429/network error with retries left: recorded, then the job re-throws. */
  | { kind: "transient"; error: string }
  /** Non-retryable failure or exhausted retries. */
  | { kind: "permanent"; error: string }
  /** 410/404: the subscription is DEFINITIVELY dead — disable it now. */
  | { kind: "gone"; error: string };

/** `last_error` is transport metadata, truncated — payloads are never stored. */
const LAST_ERROR_MAX_LENGTH = 500;

/**
 * Record one attempt's outcome in ONE transaction: bumps `attempts`, sets `delivered_at` (+ the subscription's
 * `last_used_at`) on success, and on `gone` stamps the subscription's `disabled_at` so `participates` answers
 * false from the next event on (machine-checked invalidation cleanup).
 */
export async function recordPushAttemptOutcome(
  db: AnyDb,
  pushDeliveryId: string,
  outcome: PushAttemptOutcome,
): Promise<void> {
  await withTransaction(db, async (tx) => {
    const now = new Date();
    const [updated] = await tx
      .update(pushDeliveries)
      .set({
        attempts: sql`${pushDeliveries.attempts} + 1`,
        ...(outcome.kind === "succeeded"
          ? { deliveredAt: now, lastError: null }
          : { lastError: outcome.error.slice(0, LAST_ERROR_MAX_LENGTH) }),
        updatedAt: now,
      })
      .where(eq(pushDeliveries.id, pushDeliveryId))
      .returning({ subscriptionId: pushDeliveries.pushSubscriptionId });
    if (updated === undefined) {
      throw new RangeError("no such push delivery");
    }
    if (outcome.kind === "succeeded") {
      await tx
        .update(pushSubscriptions)
        .set({ lastUsedAt: now, updatedAt: now })
        .where(eq(pushSubscriptions.id, updated.subscriptionId));
    }
    if (outcome.kind === "gone") {
      await tx
        .update(pushSubscriptions)
        .set({ disabledAt: now, updatedAt: now })
        .where(eq(pushSubscriptions.id, updated.subscriptionId));
    }
  });
}
