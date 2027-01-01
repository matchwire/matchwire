import {
  type AnyDb,
  type EmailChannelEnv,
  enqueueEmailDeliveryForNotification,
  enqueuePushDeliveriesForNotification,
  getEffectiveNotificationPreferences,
  hasActivePushSubscription,
  isEmailChannelConfigured,
  isPushChannelConfigured,
  type NotificationDelivery,
  notificationDeliveries,
  type PushChannelEnv,
  resolveNotificationEmailRecipient,
  resolveNotificationPushRealm,
  resolvePersonByToken,
  withTransaction,
} from "@matchwire/db";
import type { NotificationRecipientRealm } from "@matchwire/schema";
import { and, desc, eq, gte, isNull, sql } from "drizzle-orm";

/**
 * For the message_received roll-up, immediate email/push fan-out is
 * OFF for `message_received` (`participates` refuses) — instead this
 * 15-minute cron (a stateless scan with a generous lookback, idempotent
 * by a UNIQUE anchor) groups the window's
 * `channel='in_app'` message deliveries into digests and anchors
 * ONE external delivery per digest and channel on its LATEST
 * `notification_deliveries.id`. A candidate has one digest over every
 * organization, staff have one per organization, and a person who is both has
 * them side by side. The attempt tables' UNIQUE anchors absorb
 * re-scans: a digest goes out only when a NEW message moved the anchor, so
 * the effective rate is at most one per 15 minutes per digest per channel.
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

/** The newest message notice of one organization to one recipient on one side. */
type DigestAnchor = Pick<
  NotificationDelivery,
  "id" | "organizationId" | "addressedTo" | "recipientToken" | "occurredAt"
>;

/** The in_app message notices since `since`: what a digest is made of. */
const messageNoticesSince = (since: Date) =>
  and(
    eq(notificationDeliveries.kind, "message_received"),
    eq(notificationDeliveries.channel, "in_app"),
    gte(notificationDeliveries.occurredAt, since),
  );

/**
 * The anchors one channel sends digests on, from a recipient's newest notice
 * per organization (newest first). A candidate reads one digest over every
 * organization. Staff read one per organization, each where `realmAt` finds
 * the sign-in of that organization.
 */
async function digestAnchors(
  newest: readonly DigestAnchor[],
  realmAt: (anchor: DigestAnchor) => Promise<NotificationRecipientRealm | null>,
): Promise<DigestAnchor[]> {
  const anchors: DigestAnchor[] = [];
  for (const anchor of newest) {
    const realm = await realmAt(anchor);
    if (realm === "candidate") return [anchor];
    if (realm === "staff") anchors.push(anchor);
  }
  return anchors;
}

/** What one digest says at send time. */
export interface MessageDigestTally {
  messageCount: number;
  /** The thread the digest opens when all its messages are in one; else `null`. */
  soleThreadRef: string | null;
}

/**
 * Tally again, at send time, the messages that the digest anchored on `event`
 * covers: the same side, and for staff the same organization.
 */
export async function tallyMessageDigest(
  tx: AnyDb,
  event: Pick<NotificationDelivery, "recipientToken" | "organizationId" | "addressedTo">,
  realm: NotificationRecipientRealm,
): Promise<MessageDigestTally> {
  const since = new Date(Date.now() - MESSAGE_DIGEST_LOOKBACK_HOURS * HOUR_MS);
  const [row] = await tx
    .select({
      tally: sql<number>`count(*)::int`,
      threadCount: sql<number>`count(distinct ${notificationDeliveries.subjectRef})::int`,
      soleThreadRef: sql<string | null>`min(${notificationDeliveries.subjectRef}::text)`,
    })
    .from(notificationDeliveries)
    .where(
      and(
        messageNoticesSince(since),
        eq(notificationDeliveries.recipientToken, event.recipientToken),
        event.addressedTo === null
          ? isNull(notificationDeliveries.addressedTo)
          : eq(notificationDeliveries.addressedTo, event.addressedTo),
        realm === "staff"
          ? eq(notificationDeliveries.organizationId, event.organizationId)
          : undefined,
      ),
    );
  return {
    messageCount: Math.max(row?.tally ?? 1, 1),
    soleThreadRef: row?.threadCount === 1 ? row.soleThreadRef : null,
  };
}

/**
 * Scan the lookback window of in_app `message_received` deliveries, group by
 * recipient and side, and enqueue per group and channel the digests that
 * {@link digestAnchors} names, each anchored on its latest delivery row. Per
 * channel, the send preconditions mirror the channels' `participates`: channel
 * env configured ∧ effective (message_received, channel) preference ON ∧ a live
 * destination (verified address / sign-in and active subscription). A group
 * failing every check is skipped without writing anything.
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

  const newest: DigestAnchor[] = await db
    .selectDistinctOn(
      [
        notificationDeliveries.recipientToken,
        notificationDeliveries.addressedTo,
        notificationDeliveries.organizationId,
      ],
      {
        id: notificationDeliveries.id,
        organizationId: notificationDeliveries.organizationId,
        addressedTo: notificationDeliveries.addressedTo,
        recipientToken: notificationDeliveries.recipientToken,
        occurredAt: notificationDeliveries.occurredAt,
      },
    )
    .from(notificationDeliveries)
    .where(messageNoticesSince(since))
    .orderBy(
      notificationDeliveries.recipientToken,
      notificationDeliveries.addressedTo,
      notificationDeliveries.organizationId,
      desc(notificationDeliveries.occurredAt),
      desc(notificationDeliveries.id),
    );
  newest.sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime() || (a.id < b.id ? 1 : -1));
  const groups = new Map<string, DigestAnchor[]>();
  for (const anchor of newest) {
    const key = `${anchor.recipientToken}:${anchor.addressedTo}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [anchor]);
    else group.push(anchor);
  }

  for (const group of groups.values()) {
    const [latest] = group;
    if (latest === undefined) continue;
    const { recipientToken } = latest;
    // Resolve the anchors + per-channel preconditions; enqueue
    // through the ONE choke cores (UNIQUE anchors → re-scans write nothing).
    const plan = await withTransaction(db, async (tx) => {
      const person = await resolvePersonByToken(tx, latest.organizationId, recipientToken);
      if (person === null) return null;
      const { personId } = person;
      const preferences = await getEffectiveNotificationPreferences(tx, personId);
      const email =
        emailConfigured && preferences.message_received.email
          ? await digestAnchors(
              group,
              async (anchor) =>
                (
                  await resolveNotificationEmailRecipient(
                    tx,
                    { ...anchor, kind: "message_received" },
                    recipientToken,
                  )
                )?.realm ?? null,
            )
          : [];
      const push =
        pushConfigured &&
        preferences.message_received.push &&
        (await hasActivePushSubscription(tx, personId))
          ? await digestAnchors(group, (anchor) =>
              resolveNotificationPushRealm(tx, { ...anchor, kind: "message_received" }, personId),
            )
          : [];
      return { personId, email, push };
    });
    if (plan === null) continue;
    for (const { id, organizationId } of plan.email) {
      await enqueueEmailDeliveryForNotification(db, { organizationId }, id);
    }
    for (const { id, organizationId } of plan.push) {
      await enqueuePushDeliveriesForNotification(
        db,
        { organizationId },
        { notificationDeliveryId: id, personId: plan.personId },
      );
    }
  }
}
