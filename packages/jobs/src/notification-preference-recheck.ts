import { isExternalNotificationOn, type Transaction } from "@matchwire/db";
import type {
  NotificationExternalChannel,
  NotificationKindSend,
  NotificationPreferenceKind,
} from "@matchwire/schema";

/**
 * The second read of the person's notification setting, just before a message is sent.
 * A channel reads the same setting in `participates` when the notification is queued. The
 * person can turn the kind off after that, while the job waits or between two attempts.
 *
 * Returns the reason to record as a permanent skip when the setting is off for the
 * channel, and `null` when the message may be sent.
 */
export async function preferenceSkipReason(
  tx: Transaction,
  personId: string,
  setting: NotificationPreferenceKind | NotificationKindSend,
  channel: NotificationExternalChannel,
): Promise<string | null> {
  if (await isExternalNotificationOn(tx, personId, setting, channel)) return null;
  const row = typeof setting === "string" ? setting : setting.control.settingsRow?.key;
  return `${row} is off for ${channel} at send time`;
}
