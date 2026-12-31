import {
  isSmsNotificationKind,
  NOTIFICATION_EXTERNAL_CHANNELS,
  NOTIFICATION_PREFERENCE_DEFAULTS,
  NOTIFICATION_PREFERENCE_KINDS,
  type NotificationExternalChannel,
  type NotificationPreferenceKind,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { notificationPreferences } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The notification-preference seam contains the only writer of
 * `notification_preferences` (registered in `CHOKE_WRITE_PROTECTION`,
 * ADR-0101). A row is an EXPLICIT override of one
 * `NOTIFICATION_PREFERENCE_DEFAULTS` cell — absence means the default, so
 * a default change takes effect without a migration and never overrides an
 * explicit user choice. Mutable, erasable preference (the `subscriptions`
 * posture, ADR-0068), never capture.
 */

const preferenceKindSchema = z.enum(NOTIFICATION_PREFERENCE_KINDS);
const externalChannelSchema = z.enum(NOTIFICATION_EXTERNAL_CHANNELS);

/** kind → channel → the value in effect (defaults folded with overrides). */
export type EffectiveNotificationPreferences = Record<
  NotificationPreferenceKind,
  Record<NotificationExternalChannel, boolean>
>;

/** A fresh deep copy of the default matrix (never hand callers the constant). */
function defaultMatrix(): EffectiveNotificationPreferences {
  const matrix = {} as EffectiveNotificationPreferences;
  for (const kind of NOTIFICATION_PREFERENCE_KINDS) {
    matrix[kind] = { ...NOTIFICATION_PREFERENCE_DEFAULTS[kind] };
  }
  return matrix;
}

/**
 * Fold the person's override rows over {@link NOTIFICATION_PREFERENCE_DEFAULTS}:
 * zero rows returns the defaults verbatim; an override row wins its cell. A
 * stored row whose kind/channel fell out of the vocabulary is skipped
 * fail-closed (the ADR-0068 evaluator posture) — it neither throws nor
 * resurrects a retired cell. Accepts an open `withTransaction` transaction so
 * channel `participates` checks can ride the caller's transaction.
 */
export async function getEffectiveNotificationPreferences(
  db: AnyDb | Transaction,
  personId: string,
): Promise<EffectiveNotificationPreferences> {
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({
        kind: notificationPreferences.kind,
        channel: notificationPreferences.channel,
        enabled: notificationPreferences.enabled,
      })
      .from(notificationPreferences)
      .where(eq(notificationPreferences.personId, personId));
    const matrix = defaultMatrix();
    for (const row of rows) {
      const kind = preferenceKindSchema.safeParse(row.kind);
      const channel = externalChannelSchema.safeParse(row.channel);
      if (!kind.success || !channel.success) continue;
      matrix[kind.data][channel.data] = row.enabled;
    }
    return matrix;
  });
}

export interface SetNotificationPreferenceInput {
  personId: string;
  kind: NotificationPreferenceKind;
  channel: NotificationExternalChannel;
  enabled: boolean;
}

/**
 * Upsert ONE cell's override (the `notification_preferences_cell_unique`
 * anchor): a second write for the same cell updates the row in place —
 * never a duplicate. kind/channel parse against the closed vocabularies
 * before anything touches the database, and the sms column additionally
 * parses against the SMS canon: the channel vocabulary widens,
 * but only {@link NOTIFICATION_SMS_KINDS} rows carry a live sms cell — this
 * choke is the ONE writer, so the identity door here covers every entrance
 * (web actions and MCP add their typed refusals in front, but cannot be the
 * gate). The row is
 * written even when `enabled` equals the current default — an explicit
 * choice must survive a later default change.
 */
export async function setNotificationPreference(
  db: AnyDb,
  input: SetNotificationPreferenceInput,
): Promise<void> {
  const kind = preferenceKindSchema.parse(input.kind);
  const channel = externalChannelSchema.parse(input.channel);
  if (channel === "sms" && !isSmsNotificationKind(kind)) {
    throw new RangeError(`the sms channel serves no ${kind} cell — inert cells are not writable`);
  }
  await withTransaction(db, async (tx) => {
    await tx
      .insert(notificationPreferences)
      .values({
        personId: input.personId,
        kind,
        channel,
        enabled: input.enabled,
      })
      .onConflictDoUpdate({
        target: [
          notificationPreferences.personId,
          notificationPreferences.kind,
          notificationPreferences.channel,
        ],
        set: { enabled: input.enabled },
      });
  });
}
