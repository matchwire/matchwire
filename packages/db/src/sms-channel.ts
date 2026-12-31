import {
  DELIVER_SMS_MAX_ATTEMPTS,
  DELIVER_SMS_TASK,
  isNotificationPreferenceKind,
  isSmsNotificationKind,
  type NotificationChannel,
  notificationPreferenceKindFor,
} from "@matchwire/schema";
import { isSmsConfigured, type SmsEnv } from "@matchwire/sms";
import { and, eq } from "drizzle-orm";
import { getDb } from "./client";
import { getEffectiveNotificationPreferences } from "./notification-preferences";
import { oldestOrganizationId } from "./org";
import { enqueueJobInTx } from "./queue";
import { candidateAuthUsers, persons, smsDeliveries } from "./schema";
import type { AnyDb, Transaction } from "./transaction";
import { withTransaction } from "./transaction";

/**
 * The SMS channel is a `NotificationChannel` implementation — the
 * email channel's shape narrowed to the one same-day moment SMS earns:
 *
 * - **Participation is per recipient×kind, and SMS-scarce**: tap configured
 *   (`isSmsConfigured`, ADR-0213) ∧ the kind's preference ROW is in
 *   {@link isSmsNotificationKind} (today: `interview_reminder` only) ∧ the
 *   firing window is the same-day `"1h"` one (the 24h window stays
 *   email/push — read off the dedupe key's window label) ∧ the recipient
 *   resolves in the CANDIDATE realm to a verified number declared for
 *   contact use (`phone_contact_use`, the adjudicated D-012 reading:
 *   auth-only numbers are never texted) ∧ the effective (row, sms)
 *   preference is ON. Any miss answers `false` BEFORE a delivery row is
 *   written.
 * - **`deliver` is one short transaction**: insert the `sms_deliveries`
 *   attempt row (`onConflictDoNothing` on the UNIQUE
 *   `notification_delivery_id` idempotency anchor) and enqueue
 *   `notifications:deliver_sms` IN THE SAME transaction.
 * - **No number is stored** (render-at-send; this layer never holds a
 *   number, ADR-0213): the worker re-resolves the recipient at dispatch
 *   time, so erasure, promotion/demotion of the contact-use declaration and
 *   preference changes apply up to the last instant.
 */

/**
 * The reminder window this channel serves: the 1h-before firing is always
 * same-day, which is the whole point of the SMS reminder — the 24h (day
 * before) window keeps riding email/push only.
 */
const SMS_REMINDER_WINDOW_LABEL = "1h";

/**
 * The window label a reminder dedupe key carries
 * (`interview_reminder:${slotId}:${label}` — interview-reminders.ts), or
 * `null` for a key in any other shape. Fail closed: an event without a
 * parsable window label never reaches SMS.
 */
export function reminderWindowLabelOf(dedupeKey: string | null | undefined): string | null {
  const label = dedupeKey?.split(":")[2];
  return label !== undefined && label !== "" ? label : null;
}

/** The db handle `publishNotification` threads through the channel seam. */
function asDb(db: unknown): AnyDb | Transaction {
  return db as AnyDb | Transaction;
}

/** One resolved SMS recipient — candidate realm only (staff has no number surface). */
export interface NotificationSmsRecipient {
  personId: string;
  /** The verified number in E.164 — resolved at read time, never stored by this channel. */
  phone: string;
  locale: string;
  timeZone: string | null;
}

/**
 * Resolve a recipient token to a verified, CONTACT-USE number, or `null` —
 * the single resolver both SMS reads share (`participates` and the worker's
 * send-time re-resolution). Candidate realm only by design: the number
 * surface exists only there. The contact-use gate is the
 * adjudicated reading of the entry-lane declaration (D-012): an auth-only
 * number answers `null` exactly like a missing one — promotion to contact
 * use is the person's own one-step action on the settings screen. Fail
 * closed: erased/unknown tokens answer `null`.
 */
export async function resolveNotificationSmsRecipient(
  tx: Transaction,
  recipientToken: string,
): Promise<NotificationSmsRecipient | null> {
  const [row] = await tx
    .select({
      personId: persons.id,
      phone: persons.phone,
      locale: persons.locale,
      timeZone: persons.timeZone,
    })
    .from(persons)
    .innerJoin(candidateAuthUsers, eq(candidateAuthUsers.personId, persons.id))
    .where(and(eq(persons.subjectToken, recipientToken), eq(persons.phoneContactUse, true)))
    .limit(1);
  if (row === undefined || row.phone === null) return null;
  return { personId: row.personId, phone: row.phone, locale: row.locale, timeZone: row.timeZone };
}

/**
 * The shared insert+enqueue core: ONE attempt row per notification event
 * (the UNIQUE anchor absorbs re-publishes), and the job rides the same
 * transaction so an enqueue failure rolls the row back. Returns whether a
 * new attempt row was created.
 */
export async function enqueueSmsDeliveryForNotification(
  db: AnyDb | Transaction,
  context: { organizationId: string },
  notificationDeliveryId: string,
): Promise<{ enqueued: boolean }> {
  return await withTransaction(db, async (tx) => {
    const [inserted] = await tx
      .insert(smsDeliveries)
      .values({ notificationDeliveryId })
      .onConflictDoNothing()
      .returning({ id: smsDeliveries.id });
    // Conflict = this event already has its attempt row (idempotency
    // anchor) — its job exists; never enqueue twice.
    if (inserted === undefined) return { enqueued: false };
    await enqueueJobInTx(
      tx,
      DELIVER_SMS_TASK,
      { organizationId: context.organizationId, smsDeliveryId: inserted.id },
      { maxAttempts: DELIVER_SMS_MAX_ATTEMPTS },
    );
    return { enqueued: true };
  });
}

/** Factory (test seam): the production instance is {@link smsChannel}. */
export function createSmsChannel(
  getDatabase: () => AnyDb,
  env: SmsEnv = process.env,
): NotificationChannel {
  return {
    name: "sms",
    async participates(event, db) {
      // Env + vocabulary + window checks are db-free and answer first — a
      // tap-less self-host never opens a transaction here. The vocabulary
      // gate consults the preference ROW (a folded kind obeys its carrying
      // row), then the SMS canon: a widening of the preference vocabulary
      // never opens this channel.
      if (!isSmsConfigured(env)) return false;
      const row = notificationPreferenceKindFor(event.kind);
      if (!isNotificationPreferenceKind(row) || !isSmsNotificationKind(row)) return false;
      // Same-day only: the 24h (day-before) window keeps riding email/push.
      if (reminderWindowLabelOf(event.dedupeKey) !== SMS_REMINDER_WINDOW_LABEL) return false;
      return await withTransaction(asDb(db ?? getDatabase()), async (tx) => {
        const recipient = await resolveNotificationSmsRecipient(tx, event.recipientToken);
        if (recipient === null) return false;
        const preferences = await getEffectiveNotificationPreferences(tx, recipient.personId);
        return preferences[row].sms;
      });
    },
    async deliver(delivery, db) {
      await withTransaction(asDb(db ?? getDatabase()), async (tx) => {
        // The delivery row is service-global; the enqueue payload keeps its
        // organization axis from the oldest organization (interim seam) —
        // the email channel's posture, verbatim.
        const organizationId = await oldestOrganizationId(tx);
        if (organizationId === undefined) return;
        await enqueueSmsDeliveryForNotification(tx, { organizationId }, delivery.id);
      });
    },
  };
}

/** The production SMS channel (closes over the process pool + process env). */
export const smsChannel: NotificationChannel = createSmsChannel(getDb);
