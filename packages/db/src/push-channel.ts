import {
  DELIVER_PUSH_MAX_ATTEMPTS,
  DELIVER_PUSH_TASK,
  externalNotificationSettingFor,
  type NotificationChannel,
  type NotificationKind,
  type NotificationRecipientRealm,
  notificationRecipientRealmsFor,
} from "@matchwire/schema";
import { and, eq, isNull } from "drizzle-orm";
import { getDb } from "./client";
import { isExternalNotificationOn } from "./notification-preferences";
import { oldestOrganizationId } from "./org";
import { hasActivePushSubscription } from "./push-subscriptions";
import { enqueueJobInTx } from "./queue";
import {
  candidateAuthUsers,
  persons,
  pushDeliveries,
  pushSubscriptions,
  staffAuthUsers,
} from "./schema";
import type { AnyDb, Transaction } from "./transaction";
import { withTransaction } from "./transaction";

/**
 * The Web Push channel is a `NotificationChannel`
 * implementation — the email channel's per-person participation with the
 * webhook channel's per-destination fan-out (one attempt row + job per
 * ACTIVE subscription).
 *
 * - **Participation**: VAPID env complete ∧ the kind is in the external
 *   catalog (and not `message_received`, which uses digest delivery) ∧ the effective
 *   (kind, push) preference is ON ∧ the person has ≥1 active subscription.
 *   Any miss answers `false` before a delivery row exists.
 * - **`deliver` is one short transaction**: per active subscription, insert
 *   the `push_deliveries` attempt row (`onConflictDoNothing` on the
 *   `(subscription, notification_delivery)` anchor) and enqueue
 *   `notifications:deliver_push` in the SAME transaction.
 */

export interface PushChannelEnv {
  MW_VAPID_PUBLIC_KEY?: string;
  MW_VAPID_PRIVATE_KEY?: string;
  MW_VAPID_SUBJECT?: string;
}

/** All three VAPID envs set ⇒ the push channel participates. */
export function isPushChannelConfigured(env: PushChannelEnv = process.env): boolean {
  return (
    Boolean(env.MW_VAPID_PUBLIC_KEY) &&
    Boolean(env.MW_VAPID_PRIVATE_KEY) &&
    Boolean(env.MW_VAPID_SUBJECT)
  );
}

/** The db handle `publishNotification` threads through the channel seam. */
function asDb(db: unknown): AnyDb | Transaction {
  return db as AnyDb | Transaction;
}

/** recipientToken → the person, or null (erased/unknown). */
export async function resolvePersonByToken(
  tx: Transaction,
  _organizationId: string,
  recipientToken: string,
): Promise<{ personId: string } | null> {
  const [row] = await tx
    .select({ personId: persons.id })
    .from(persons)
    .where(eq(persons.subjectToken, recipientToken))
    .limit(1);
  return row ?? null;
}

/**
 * Match the email resolver's candidate-first order for shared kinds. Push uses a
 * subscription, so test each identity without requiring a verified email address.
 * Staff-only kinds always use the staff destination. Answer `null` when a kind that staff
 * can receive finds no sign-in it may go to: a removed staff member has none.
 */
export async function resolveNotificationPushRealm(
  tx: Transaction,
  kind: NotificationKind,
  personId: string,
): Promise<NotificationRecipientRealm | null> {
  const realms = notificationRecipientRealmsFor(kind);
  if (!realms.staff) return "candidate";
  if (realms.candidate) {
    const [candidate] = await tx
      .select({ id: candidateAuthUsers.id })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.personId, personId))
      .limit(1);
    if (candidate !== undefined) return "candidate";
  }
  const [staff] = await tx
    .select({ id: staffAuthUsers.id })
    .from(staffAuthUsers)
    .where(eq(staffAuthUsers.personId, personId))
    .limit(1);
  return staff !== undefined ? "staff" : null;
}

/**
 * The shared fan-out core (channel `deliver` + the digest cron's push arm):
 * one attempt row + job per ACTIVE subscription of the person, all riding
 * one transaction; the UNIQUE anchor absorbs re-publishes and re-scans.
 */
export async function enqueuePushDeliveriesForNotification(
  db: AnyDb | Transaction,
  context: { organizationId: string },
  input: { notificationDeliveryId: string; personId: string },
): Promise<{ enqueued: number }> {
  return await withTransaction(db, async (tx) => {
    const subscriptions = await tx
      .select({ id: pushSubscriptions.id })
      .from(pushSubscriptions)
      .where(
        and(eq(pushSubscriptions.personId, input.personId), isNull(pushSubscriptions.disabledAt)),
      );
    let enqueued = 0;
    for (const subscription of subscriptions) {
      const [inserted] = await tx
        .insert(pushDeliveries)
        .values({
          pushSubscriptionId: subscription.id,
          notificationDeliveryId: input.notificationDeliveryId,
        })
        .onConflictDoNothing()
        .returning({ id: pushDeliveries.id });
      // Conflict = this subscription×event pair already has its attempt
      // row — its job exists; never enqueue twice.
      if (inserted !== undefined) {
        await enqueueJobInTx(
          tx,
          DELIVER_PUSH_TASK,
          { organizationId: context.organizationId, pushDeliveryId: inserted.id },
          { maxAttempts: DELIVER_PUSH_MAX_ATTEMPTS },
        );
        enqueued += 1;
      }
    }
    return { enqueued };
  });
}

/** Factory (test seam): the production instance is {@link pushChannel}. */
export function createPushChannel(
  getDatabase: () => AnyDb,
  env: PushChannelEnv = process.env,
): NotificationChannel {
  return {
    name: "push",
    async participates(event, db) {
      if (!isPushChannelConfigured(env)) return false;
      // The vocabulary gate consults the preference ROW — a folded kind
      // obeys its carrying row's switch.
      const setting = externalNotificationSettingFor(event.kind);
      if (setting === null) return false;
      // Message notifications use the 15-minute digest, never immediate delivery.
      if (setting === "message_received") return false;
      return await withTransaction(asDb(db ?? getDatabase()), async (tx) => {
        const person = await resolvePersonByToken(tx, event.organizationId, event.recipientToken);
        if (person === null) return false;
        // A kind a loaded module added goes to staff only: with no staff sign-in, nothing is queued.
        if (
          typeof setting !== "string" &&
          (await resolveNotificationPushRealm(tx, event.kind, person.personId)) === null
        ) {
          return false;
        }
        if (!(await isExternalNotificationOn(tx, person.personId, setting, "push"))) return false;
        return await hasActivePushSubscription(tx, person.personId);
      });
    },
    async deliver(delivery, db) {
      await withTransaction(asDb(db ?? getDatabase()), async (tx) => {
        // The delivery row is service-global; the enqueue payload keeps its
        // organization axis from the oldest organization (interim seam) —
        // NOT the subject's organization. A send-time read that filters by
        // this axis misses for every other organization: the worker must
        // scope by the delivery row's own unguessable refs instead (the
        // `resolveNotificationEmailRecipient` posture).
        const organizationId = await oldestOrganizationId(tx);
        if (organizationId === undefined) return;
        const person = await resolvePersonByToken(tx, organizationId, delivery.recipientToken);
        // Erased between participates and deliver: nothing to fan out to.
        if (person === null) return;
        await enqueuePushDeliveriesForNotification(
          tx,
          { organizationId },
          { notificationDeliveryId: delivery.id, personId: person.personId },
        );
      });
    },
  };
}

/** The production push channel (closes over the process pool + process env). */
export const pushChannel: NotificationChannel = createPushChannel(getDb);
