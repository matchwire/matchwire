import {
  CANDIDATE_NOTIFICATION_RECIPIENT_KINDS,
  DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS,
  DELIVER_PERSON_WEBHOOK_TASK,
  type NotificationChannel,
  type NotificationKind,
} from "@matchwire/schema";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { getDb } from "./client";
import { resolvePersonByToken } from "./push-channel";
import { enqueueJobInTx } from "./queue";
import { personWebhookDeliveries, personWebhookEndpoints } from "./schema";
import type { AnyDb, Transaction } from "./transaction";
import { withTransaction } from "./transaction";

/**
 * Restrict delivery to the recipient's active endpoints that accept the event kind. A
 * person may also hold a staff role, so never forward staff-only events to a candidate
 * endpoint, even with no filter. Use the endpoint's kinds filter across all work classes.
 * Deliver each `message_received` event individually without applying email digest
 * rules or notification preferences. Create a separate attempt and task for each
 * eligible endpoint.
 */

/**
 * The kind gate the registration enum enforces, applied at delivery too: a
 * kind no candidate can receive fans out to no person endpoint, whatever the
 * endpoint's `kinds` filter says.
 */
function isCandidateReceivable(kind: NotificationKind): boolean {
  return CANDIDATE_NOTIFICATION_RECIPIENT_KINDS.includes(kind);
}

function matchingEndpoints(personId: string, kind: string) {
  return and(
    eq(personWebhookEndpoints.personId, personId),
    eq(personWebhookEndpoints.active, true),
    isNull(personWebhookEndpoints.autoDisabledAt),
    or(isNull(personWebhookEndpoints.kinds), sql`${kind} = ANY(${personWebhookEndpoints.kinds})`),
  );
}

/** The db handle `publishNotification` threads through the channel seam. */
function asDb(db: unknown): AnyDb | Transaction {
  // The seam types `db` as unknown (the schema package is db-free); every
  // caller inside this package passes its own AnyDb / Transaction.
  return db as AnyDb | Transaction;
}

/** Factory (test seam): the production instance is {@link personWebhookChannel}. */
export function createPersonWebhookChannel(getDatabase: () => AnyDb): NotificationChannel {
  return {
    name: "person_webhook",
    async participates(event, db) {
      if (!isCandidateReceivable(event.kind)) return false;
      return await withTransaction(asDb(db ?? getDatabase()), async (tx) => {
        // No person, no person-webhook: an erased or unknown recipient token
        // resolves to nobody, so no capture row is ever written.
        const person = await resolvePersonByToken(tx, event.organizationId, event.recipientToken);
        if (person === null) return false;
        const [row] = await tx
          .select({ id: personWebhookEndpoints.id })
          .from(personWebhookEndpoints)
          .where(matchingEndpoints(person.personId, event.kind))
          .limit(1);
        return row !== undefined;
      });
    },
    async deliver(delivery, db) {
      // Mirrors participates: a non-receivable kind writes no attempt row and
      // enqueues no job, even for a capture row written by another path.
      if (!isCandidateReceivable(delivery.kind)) return;
      await withTransaction(asDb(db ?? getDatabase()), async (tx) => {
        const person = await resolvePersonByToken(
          tx,
          delivery.organizationId,
          delivery.recipientToken,
        );
        // Erased between participates and deliver: nothing to fan out to.
        if (person === null) return;
        const endpoints = await tx
          .select({ id: personWebhookEndpoints.id })
          .from(personWebhookEndpoints)
          .where(matchingEndpoints(person.personId, delivery.kind));
        for (const endpoint of endpoints) {
          const [inserted] = await tx
            .insert(personWebhookDeliveries)
            .values({ endpointId: endpoint.id, notificationDeliveryId: delivery.id })
            .onConflictDoNothing()
            .returning({ id: personWebhookDeliveries.id });
          // Conflict = this endpoint×event pair already has its attempt
          // row (idempotency anchor) — its job exists; never enqueue twice.
          if (inserted !== undefined) {
            await enqueueJobInTx(
              tx,
              DELIVER_PERSON_WEBHOOK_TASK,
              { personWebhookDeliveryId: inserted.id },
              { maxAttempts: DELIVER_PERSON_WEBHOOK_MAX_ATTEMPTS },
            );
          }
        }
      });
    },
  };
}

/** The production person-webhook channel (closes over the process pool). */
export const personWebhookChannel: NotificationChannel = createPersonWebhookChannel(getDb);
