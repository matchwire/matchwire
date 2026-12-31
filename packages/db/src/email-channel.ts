import {
  DELIVER_EMAIL_MAX_ATTEMPTS,
  DELIVER_EMAIL_TASK,
  isEmailExcludedNotificationKind,
  isNotificationPreferenceKind,
  type NotificationChannel,
  type NotificationKind,
  notificationPreferenceKindFor,
  type NotificationRecipientRealm,
  notificationRecipientRealmsFor,
} from "@matchwire/schema";
import { and, asc, eq } from "drizzle-orm";
import { getDb } from "./client";
import { isEmailSuppressed } from "./email-suppression";
import { getEffectiveNotificationPreferences } from "./notification-preferences";
import { oldestOrganizationId } from "./org";
import { enqueueJobInTx } from "./queue";
import { candidateAuthUsers, emailDeliveries, persons, staffAuthUsers } from "./schema";
import type { AnyDb, Transaction } from "./transaction";
import { withTransaction } from "./transaction";

/**
 * The email channel (ADR-0068/0106) is a
 * `NotificationChannel` implementation — the webhook channel's shape with a
 * per-PERSON participation predicate instead of per-organization endpoints.
 *
 * - **Participation is per recipient×kind**: SMTP configured ∧ the kind's
 *   preference ROW ({@link notificationPreferenceKindFor} — folded kinds
 *   obey their carrying row) is in the external-channel catalog
 *   (and not `message_received`, which rides the digest cron) ∧ the
 *   recipient resolves to a verified sign-in address in a realm the kind
 *   addresses ∧ the effective (row, email) preference is
 *   ON. Any miss answers `false` BEFORE a delivery row is written — an
 *   SMTP-less self-host accrues NO dead `channel='email'` rows (silent
 *   skip lives here).
 * - **`deliver` is one short transaction**: insert the `email_deliveries`
 *   attempt row (`onConflictDoNothing` on the UNIQUE
 *   `notification_delivery_id` idempotency anchor) and enqueue
 *   `notifications:deliver_email` IN THE SAME transaction. Re-publishes
 *   collapse onto the existing row (no second enqueue).
 * - **No address is stored** (render-at-send, ADR-0068): the worker
 *   re-resolves the recipient at dispatch time, so erasure and preference
 *   changes apply up to the last instant.
 */

export interface EmailChannelEnv {
  MW_SMTP_URL?: string;
  MW_SMTP_FROM?: string;
}

/**
 * Both SMTP envs set ⇒ the email channel participates. The same predicate
 * as apps/web's auth `isMailerConfigured` (the two tiers share the env
 * variables, ADR-0098) — duplicated here because `@matchwire/db` cannot
 * import the web tier.
 */
export function isEmailChannelConfigured(env: EmailChannelEnv = process.env): boolean {
  return Boolean(env.MW_SMTP_URL) && Boolean(env.MW_SMTP_FROM);
}

/** The db handle `publishNotification` threads through the channel seam. */
function asDb(db: unknown): AnyDb | Transaction {
  return db as AnyDb | Transaction;
}

/** One resolved external-mail recipient, tagged with the realm that satisfied it. */
export interface NotificationEmailRecipient {
  personId: string;
  email: string;
  locale: string;
  timeZone: string | null;
  /** Which realm's sign-in identity resolved — selects copy and landing (R3). */
  realm: NotificationRecipientRealm;
}

/**
 * Resolve a recipient token to a VERIFIED sign-in address for `kind`, or
 * `null` — the realm-aware single resolver every email read shares
 * (`participates`, the send-time re-resolution, the digest scan).
 * Resolution follows the kind's recipient-realm eligibility
 * ({@link notificationRecipientRealmsFor}), candidate→staff: existing
 * candidate recipients keep byte-identical behavior and staff resolution is
 * a pure addition. `candidate_auth_users.email` / `staff_auth_users.email`
 * (verified) are deliberately the ONLY sources — `persons.email` is
 * self-declared and unverified. `_organizationId` is deliberately unused:
 * delivery rows are service-global and the enqueue payload's organization
 * axis is the interim oldest-organization seam (scoping by it would miss
 * every other organization); the unguessable recipient token alone anchors
 * the read — a multi-seat staff person resolves their OLDEST seat,
 * deterministically. Fail closed: erased/unknown tokens and unverified
 * addresses answer `null`.
 */
export async function resolveNotificationEmailRecipient(
  tx: Transaction,
  _organizationId: string,
  kind: NotificationKind,
  recipientToken: string,
): Promise<NotificationEmailRecipient | null> {
  const realms = notificationRecipientRealmsFor(kind);
  if (realms.candidate) {
    const [row] = await tx
      .select({
        personId: persons.id,
        email: candidateAuthUsers.email,
        locale: persons.locale,
        timeZone: persons.timeZone,
      })
      .from(persons)
      .innerJoin(candidateAuthUsers, eq(candidateAuthUsers.personId, persons.id))
      .where(
        and(eq(persons.subjectToken, recipientToken), eq(candidateAuthUsers.emailVerified, true)),
      )
      .limit(1);
    if (row !== undefined) return { ...row, realm: "candidate" };
  }
  if (realms.staff) {
    const [row] = await tx
      .select({
        personId: persons.id,
        email: staffAuthUsers.email,
        locale: persons.locale,
        timeZone: persons.timeZone,
      })
      .from(persons)
      .innerJoin(staffAuthUsers, eq(staffAuthUsers.personId, persons.id))
      .where(and(eq(persons.subjectToken, recipientToken), eq(staffAuthUsers.emailVerified, true)))
      .orderBy(asc(staffAuthUsers.createdAt), asc(staffAuthUsers.id))
      .limit(1);
    if (row !== undefined) return { ...row, realm: "staff" };
  }
  return null;
}

/**
 * The shared insert+enqueue core: ONE attempt row per notification event
 * (the UNIQUE anchor absorbs re-publishes AND the digest cron's re-scans),
 * and the job rides the same transaction so an enqueue failure rolls
 * the row back). Returns whether a new attempt row was created.
 */
export async function enqueueEmailDeliveryForNotification(
  db: AnyDb | Transaction,
  context: { organizationId: string },
  notificationDeliveryId: string,
): Promise<{ enqueued: boolean }> {
  return await withTransaction(db, async (tx) => {
    const [inserted] = await tx
      .insert(emailDeliveries)
      .values({ notificationDeliveryId })
      .onConflictDoNothing()
      .returning({ id: emailDeliveries.id });
    // Conflict = this event already has its attempt row (idempotency
    // anchor) — its job exists; never enqueue twice.
    if (inserted === undefined) return { enqueued: false };
    await enqueueJobInTx(
      tx,
      DELIVER_EMAIL_TASK,
      { organizationId: context.organizationId, emailDeliveryId: inserted.id },
      { maxAttempts: DELIVER_EMAIL_MAX_ATTEMPTS },
    );
    return { enqueued: true };
  });
}

/** Factory (test seam): the production instance is {@link emailChannel}. */
export function createEmailChannel(
  getDatabase: () => AnyDb,
  env: EmailChannelEnv = process.env,
): NotificationChannel {
  return {
    name: "email",
    async participates(event, db) {
      // Env + vocabulary checks are db-free and answer first (cheap, and an
      // SMTP-less self-host never opens a transaction here). The vocabulary
      // gate consults the preference ROW — a folded kind obeys its carrying
      // row's switch.
      if (!isEmailChannelConfigured(env)) return false;
      const preferenceKind = notificationPreferenceKindFor(event.kind);
      if (!isNotificationPreferenceKind(preferenceKind)) return false;
      // Message notifications use the 15-minute digest, never immediate delivery.
      if (preferenceKind === "message_received") return false;
      // Rows this channel refuses outright (ADR-0164; empty) —
      // the canon lives in @matchwire/schema so any future settings-surface
      // refusal reads the same seat.
      if (isEmailExcludedNotificationKind(preferenceKind)) return false;
      const kind = event.kind;
      return await withTransaction(asDb(db ?? getDatabase()), async (tx) => {
        const recipient = await resolveNotificationEmailRecipient(
          tx,
          event.organizationId,
          kind,
          event.recipientToken,
        );
        if (recipient === null) return false;
        // Suppressed address (ADR-0124): a provider-verdict dead recipient
        // is the same silent skip as SMTP-less/unverified/preference-OFF —
        // no delivery row is ever written for it (staff addresses included).
        if (await isEmailSuppressed(tx, recipient.email)) return false;
        const preferences = await getEffectiveNotificationPreferences(tx, recipient.personId);
        return preferences[preferenceKind].email;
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
        await enqueueEmailDeliveryForNotification(tx, { organizationId }, delivery.id);
      });
    },
  };
}

/** The production email channel (closes over the process pool + process env). */
export const emailChannel: NotificationChannel = createEmailChannel(getDb);
