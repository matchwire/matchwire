import {
  DELIVER_PUSH_MAX_ATTEMPTS,
  DELIVER_PUSH_TASK,
  externalNotificationSettingFor,
  type NotificationChannel,
  type NotificationRecipientRealm,
  notificationRecipientRealmsFor,
} from "@matchwire/schema";
import { and, eq, isNull } from "drizzle-orm";
import { getDb } from "./client";
import { type NotificationAddress, notificationSidesFor } from "./email-channel";
import { isExternalNotificationOn } from "./notification-preferences";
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
 * The side whose voice and links a push speaks with, by the email resolver's
 * rule ({@link notificationSidesFor}, candidate first). Push goes to the
 * person's browsers, so it tests each sign-in without requiring a verified
 * address. A staff sign-in counts only at the notification's own organization.
 * Answer `null` when a kind that staff can receive finds no sign-in it may go
 * to: a staff member removed from that organization has none there.
 */
export async function resolveNotificationPushRealm(
  tx: Transaction,
  address: NotificationAddress,
  personId: string,
): Promise<NotificationRecipientRealm | null> {
  if (!notificationRecipientRealmsFor(address.kind).staff) return "candidate";
  const sides = notificationSidesFor(address);
  if (sides.candidate) {
    const [candidate] = await tx
      .select({ id: candidateAuthUsers.id })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.personId, personId))
      .limit(1);
    if (candidate !== undefined) return "candidate";
  }
  if (!sides.staff) return null;
  const [staff] = await tx
    .select({ id: staffAuthUsers.id })
    .from(staffAuthUsers)
    .where(
      and(
        eq(staffAuthUsers.personId, personId),
        eq(staffAuthUsers.organizationId, address.organizationId),
      ),
    )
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
        // A kind a loaded module added goes to staff only: with no sign-in at the organization, nothing is queued.
        if (
          typeof setting !== "string" &&
          (await resolveNotificationPushRealm(tx, event, person.personId)) === null
        ) {
          return false;
        }
        if (!(await isExternalNotificationOn(tx, person.personId, setting, "push"))) return false;
        return await hasActivePushSubscription(tx, person.personId);
      });
    },
    async deliver(delivery, db) {
      await withTransaction(asDb(db ?? getDatabase()), async (tx) => {
        const { organizationId } = delivery;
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
