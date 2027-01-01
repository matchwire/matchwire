import {
  addedNotificationSettingsRows,
  isSmsNotificationKind,
  NOTIFICATION_EXTERNAL_CHANNELS,
  NOTIFICATION_PREFERENCE_DEFAULTS,
  NOTIFICATION_PREFERENCE_KINDS,
  type NotificationExternalChannel,
  type NotificationKindSend,
  type NotificationPreferenceKind,
} from "@matchwire/schema";
import { and, eq, inArray } from "drizzle-orm";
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

/** The two channels a settings line a loaded module added has a switch for. */
export type AddedNotificationSettingChannel = Exclude<NotificationExternalChannel, "sms">;

/**
 * The person's choices on the settings lines a loaded module added, by line
 * key. Both channels are on until the person turns one off. A stored row of a
 * line this process does not have is left out.
 */
export async function getAddedNotificationPreferences(
  db: AnyDb | Transaction,
  personId: string,
): Promise<Record<string, Record<AddedNotificationSettingChannel, boolean>>> {
  const keys = addedNotificationSettingsRows().map(({ key }) => key);
  const choices = Object.fromEntries(keys.map((key) => [key, { email: true, push: true }]));
  if (keys.length === 0) return choices;
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select()
      .from(notificationPreferences)
      .where(
        and(
          eq(notificationPreferences.personId, personId),
          inArray(notificationPreferences.kind, keys),
        ),
      );
    for (const { kind, channel, enabled } of rows) {
      const choice = choices[kind];
      if (choice !== undefined && (channel === "email" || channel === "push")) {
        choice[channel] = enabled;
      }
    }
    return choices;
  });
}

/**
 * Whether the person receives a notice on `channel`, given what decides it
 * (`externalNotificationSettingFor`). A notice that the person asked for on
 * another screen has no setting here, so it is always on.
 */
export async function isExternalNotificationOn(
  db: AnyDb | Transaction,
  personId: string,
  setting: NotificationPreferenceKind | NotificationKindSend,
  channel: NotificationExternalChannel,
): Promise<boolean> {
  if (typeof setting === "string") {
    return (await getEffectiveNotificationPreferences(db, personId))[setting][channel];
  }
  // A kind a loaded module added has no SMS.
  if (channel === "sms") return false;
  const row = setting.control.settingsRow;
  if (row === undefined) return true;
  return (await getAddedNotificationPreferences(db, personId))[row.key]?.[channel] === true;
}

export type SetNotificationPreferenceInput = {
  personId: string;
  channel: NotificationExternalChannel;
  enabled: boolean;
} & (
  | { kind: NotificationPreferenceKind; addedRow?: never }
  /** The key of a settings line a loaded module added. */
  | { addedRow: string; kind?: never }
);

/**
 * Upsert ONE cell's override (the `notification_preferences_cell_unique`
 * anchor): a second write for the same cell updates the row in place —
 * never a duplicate. kind/channel parse against the closed vocabularies
 * before anything touches the database, and the sms column additionally
 * parses against the SMS canon: the channel vocabulary widens,
 * but only {@link NOTIFICATION_SMS_KINDS} rows carry a live sms cell — this
 * choke is the ONE writer, so the identity door here covers every entrance
 * (web actions and MCP add their typed refusals in front, but cannot be the
 * gate). A line a loaded module added is checked against the lines this
 * process has, and it has no sms cell. The row is
 * written even when `enabled` equals the current default — an explicit
 * choice must survive a later default change.
 */
export async function setNotificationPreference(
  db: AnyDb,
  input: SetNotificationPreferenceInput,
): Promise<void> {
  const channel = externalChannelSchema.parse(input.channel);
  const kind = input.addedRow ?? preferenceKindSchema.parse(input.kind);
  if (
    input.addedRow !== undefined &&
    !addedNotificationSettingsRows().some(({ key }) => key === input.addedRow)
  ) {
    throw new RangeError(`"${input.addedRow}" is not a settings line of this process`);
  }
  if (channel === "sms" && (input.kind === undefined || !isSmsNotificationKind(input.kind))) {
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
