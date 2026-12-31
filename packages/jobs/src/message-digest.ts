import {
  type AnyDb,
  type EmailChannelEnv,
  enqueueEmailDeliveryForNotification,
  enqueuePushDeliveriesForNotification,
  getEffectiveNotificationPreferences,
  hasActivePushSubscription,
  isEmailChannelConfigured,
  isPushChannelConfigured,
  notificationDeliveries,
  oldestOrganizationId,
  type PushChannelEnv,
  resolveNotificationEmailRecipient,
  resolvePersonByToken,
  withTransaction,
} from "@matchwire/db";
import { and, desc, eq, gte, max } from "drizzle-orm";

/**
 * For the message_received roll-up, immediate email/push fan-out is
 * OFF for `message_received` (`participates` refuses) — instead this
 * 15-minute cron (a stateless scan with a generous lookback, idempotent
 * by a UNIQUE anchor) groups the window's
 * `channel='in_app'` message deliveries per recipient and anchors
 * ONE external delivery per channel on the group's LATEST
 * `notification_deliveries.id`. The attempt tables' UNIQUE anchors absorb
 * re-scans: a digest goes out only when a NEW message moved the anchor, so
 * the effective rate is at most one per 15 minutes per person per channel.
 * Bodies re-tally at send time (`deliver-email.ts` / `deliver-push.ts`).
 */

/** The Graphile task identifier (crontab + task list). */
export const MESSAGE_DIGEST_TASK = "notifications:message_digest";

/** Cron cadence in minutes; tune the schedule by editing this constant. */
export const MESSAGE_DIGEST_CRON_MINUTES = 15;

/** Scan lookback in hours — generously overlaps the cadence. */
export const MESSAGE_DIGEST_LOOKBACK_HOURS = 48;

const HOUR_MS = 60 * 60 * 1000;

/** Injectable seams (defaults are the real ones). */
export interface MessageDigestDeps {
  env?: EmailChannelEnv & PushChannelEnv;
  /** The scan's "now" — injectable so tests can pin the lookback window. */
  now?: () => Date;
}

/**
 * Scan the lookback window of in_app `message_received` deliveries, group
 * by recipient, and enqueue AT MOST one email attempt and one
 * per-subscription push fan-out per group, anchored on the group's latest
 * delivery row. Per group and per channel, the send preconditions mirror
 * the channels' `participates`: channel env configured ∧ effective
 * (message_received, channel) preference ON ∧ a live destination (verified
 * address / active subscription). A group failing every check is skipped
 * without writing anything.
 */
export async function publishMessageDigests(
  db: AnyDb,
  deps: MessageDigestDeps = {},
): Promise<void> {
  const env = deps.env ?? process.env;
  const emailConfigured = isEmailChannelConfigured(env);
  const pushConfigured = isPushChannelConfigured(env);
  // Neither external channel configured: the whole scan is a no-op.
  if (!emailConfigured && !pushConfigured) return;
  const now = deps.now?.() ?? new Date();
  const since = new Date(now.getTime() - MESSAGE_DIGEST_LOOKBACK_HOURS * HOUR_MS);

  const messageWindow = (recipientToken?: string) =>
    and(
      eq(notificationDeliveries.kind, "message_received"),
      eq(notificationDeliveries.channel, "in_app"),
      gte(notificationDeliveries.occurredAt, since),
      ...(recipientToken === undefined
        ? []
        : [eq(notificationDeliveries.recipientToken, recipientToken)]),
    );

  const groups = await db
    .select({
      recipientToken: notificationDeliveries.recipientToken,
      latestAt: max(notificationDeliveries.occurredAt),
    })
    .from(notificationDeliveries)
    .where(messageWindow())
    .groupBy(notificationDeliveries.recipientToken);
  if (groups.length === 0) return;

  // Recipients are service-global; the disclosure-context seam still wants a
  // organization id, satisfied by the deterministic oldest organization until the
  // context vocabulary itself is cleaned up.
  const organizationId = await withTransaction(db, oldestOrganizationId);
  if (organizationId === undefined) return;
  const context = { organizationId };

  for (const group of groups) {
    // Resolve the anchor + per-channel preconditions; enqueue
    // through the ONE choke cores (UNIQUE anchors → re-scans write nothing).
    const plan = await withTransaction(db, async (tx) => {
      const person = await resolvePersonByToken(tx, context.organizationId, group.recipientToken);
      if (person === null) return null;
      const preferences = await getEffectiveNotificationPreferences(tx, person.personId);
      const email =
        emailConfigured &&
        preferences.message_received.email &&
        (await resolveNotificationEmailRecipient(
          tx,
          context.organizationId,
          "message_received",
          group.recipientToken,
        )) !== null;
      const push =
        pushConfigured &&
        preferences.message_received.push &&
        (await hasActivePushSubscription(tx, person.personId));
      if (!email && !push) return null;
      const [anchor] = await tx
        .select({ id: notificationDeliveries.id })
        .from(notificationDeliveries)
        .where(messageWindow(group.recipientToken))
        .orderBy(desc(notificationDeliveries.occurredAt), desc(notificationDeliveries.id))
        .limit(1);
      if (anchor === undefined) return null;
      return { personId: person.personId, anchorId: anchor.id, email, push };
    });
    if (plan === null) continue;
    if (plan.email) {
      await enqueueEmailDeliveryForNotification(db, context, plan.anchorId);
    }
    if (plan.push) {
      await enqueuePushDeliveriesForNotification(db, context, {
        notificationDeliveryId: plan.anchorId,
        personId: plan.personId,
      });
    }
  }
}
