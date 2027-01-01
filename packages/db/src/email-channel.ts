import {
  DELIVER_EMAIL_MAX_ATTEMPTS,
  DELIVER_EMAIL_TASK,
  externalNotificationSettingFor,
  isEmailExcludedNotificationKind,
  type NotificationAddressee,
  type NotificationChannel,
  type NotificationKind,
  type NotificationRecipientRealm,
  notificationRecipientRealmsFor,
} from "@matchwire/schema";
import { and, asc, eq, exists, ne } from "drizzle-orm";
import { getDb } from "./client";
import { isEmailSuppressed } from "./email-suppression";
import { isExternalNotificationOn } from "./notification-preferences";
import { enqueueJobInTx } from "./queue";
import {
  candidateAuthUsers,
  emailDeliveries,
  organizations,
  orgMemberships,
  persons,
  staffAuthUsers,
} from "./schema";
import type { AnyDb, Transaction } from "./transaction";
import { withTransaction } from "./transaction";

/**
 * The email channel (ADR-0068/0106) is a
 * `NotificationChannel` implementation — the webhook channel's shape with a
 * per-PERSON participation predicate instead of per-organization endpoints.
 *
 * - **Participation is per recipient×kind**: SMTP configured ∧ the kind's
 *   preference ROW ({@link externalNotificationSettingFor} — folded kinds
 *   obey their carrying row) is in the external-channel catalog
 *   (and not `message_received`, which rides the digest cron) ∧ the
 *   recipient resolves to a verified sign-in address on the side the event
 *   is addressed to (for staff, at the event's organization) ∧ the effective (row, email) preference is
 *   ON. A kind a loaded module added obeys its own `send` in place of the
 *   core row. Any miss answers `false` BEFORE a delivery row is written — an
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

/** What decides which of a person's sign-ins one notification may go to. */
export interface NotificationAddress {
  /** The organization the notification belongs to. */
  organizationId: string;
  kind: NotificationKind;
  /** The side the publisher stated; `null` on a row older than that record. */
  addressedTo: NotificationAddressee | null;
}

/**
 * The sides whose sign-in may receive one notification: the stated side, where
 * the kind reaches it. Without a stated side, every side that the kind reaches.
 */
export function notificationSidesFor({
  kind,
  addressedTo,
}: Pick<NotificationAddress, "kind" | "addressedTo">): { candidate: boolean; staff: boolean } {
  const realms = notificationRecipientRealmsFor(kind);
  return {
    candidate: realms.candidate && addressedTo !== "staff",
    staff: realms.staff && addressedTo !== "candidate",
  };
}

/**
 * Resolve a recipient token to a VERIFIED sign-in address for one notification,
 * or `null` — the single resolver every email read shares (`participates`, the
 * send-time re-resolution, the digest scan). {@link notificationSidesFor} says
 * which sides it may use, candidate first. A staff address is only ever the
 * sign-in at the notification's own organization: a person with seats at two
 * organizations never gets one's notice at the other's address, also when
 * the right sign-in is unverified or gone. `candidate_auth_users.email` /
 * `staff_auth_users.email` (verified) are deliberately the ONLY sources —
 * `persons.email` is self-declared and unverified. Fail closed: erased/unknown
 * tokens and unverified addresses answer `null`.
 */
export async function resolveNotificationEmailRecipient(
  tx: Transaction,
  address: NotificationAddress,
  recipientToken: string,
): Promise<NotificationEmailRecipient | null> {
  const sides = notificationSidesFor(address);
  if (sides.candidate) {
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
  if (sides.staff) {
    const [row] = await tx
      .select({
        personId: persons.id,
        email: staffAuthUsers.email,
        locale: persons.locale,
        timeZone: persons.timeZone,
      })
      .from(persons)
      .innerJoin(staffAuthUsers, eq(staffAuthUsers.personId, persons.id))
      .where(
        and(
          eq(persons.subjectToken, recipientToken),
          eq(staffAuthUsers.organizationId, address.organizationId),
          eq(staffAuthUsers.emailVerified, true),
        ),
      )
      .orderBy(asc(staffAuthUsers.createdAt), asc(staffAuthUsers.id))
      .limit(1);
    if (row !== undefined) return { ...row, realm: "staff" };
  }
  return null;
}

/**
 * The organization's name when a staff notice has to say it: the recipient
 * holds a seat at another organization too. `null` for everyone else, whose
 * notices can only be about the one organization.
 */
export async function organizationNameForStaffNotice(
  db: AnyDb | Transaction,
  organizationId: string,
  personId: string,
): Promise<string | null> {
  const otherSeat = db
    .select({ id: orgMemberships.id })
    .from(orgMemberships)
    .where(
      and(eq(orgMemberships.personId, personId), ne(orgMemberships.organizationId, organizationId)),
    );
  const [row] = await db
    .select({ name: organizations.name })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), exists(otherSeat)))
    .limit(1);
  return row?.name ?? null;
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
      const setting = externalNotificationSettingFor(event.kind);
      if (setting === null) return false;
      // Message notifications use the 15-minute digest, never immediate delivery.
      if (setting === "message_received") return false;
      // Rows this channel refuses outright (ADR-0164; empty) —
      // the canon lives in @matchwire/schema so any future settings-surface
      // refusal reads the same seat.
      if (typeof setting === "string" && isEmailExcludedNotificationKind(setting)) return false;
      return await withTransaction(asDb(db ?? getDatabase()), async (tx) => {
        const recipient = await resolveNotificationEmailRecipient(tx, event, event.recipientToken);
        if (recipient === null) return false;
        // Suppressed address (ADR-0124): a provider-verdict dead recipient
        // is the same silent skip as SMTP-less/unverified/preference-OFF —
        // no delivery row is ever written for it (staff addresses included).
        if (await isEmailSuppressed(tx, recipient.email)) return false;
        return await isExternalNotificationOn(tx, recipient.personId, setting, "email");
      });
    },
    async deliver(delivery, db) {
      await enqueueEmailDeliveryForNotification(
        asDb(db ?? getDatabase()),
        { organizationId: delivery.organizationId },
        delivery.id,
      );
    },
  };
}

/** The production email channel (closes over the process pool + process env). */
export const emailChannel: NotificationChannel = createEmailChannel(getDb);
