import { declareExtensionSlot, type ExtensionBundleSlot } from "./slot";

/**
 * One notification channel an EE module adds after the core channels of
 * every notification fire point. Spelled without
 * `@matchwire/schema`'s types, which this package does not depend on: the
 * module writes the entry as a `NotificationChannel` of that package, and
 * `@matchwire/db`'s `defaultChannels()` reads it back as one when it composes
 * the list a fire point delivers to. The two functions are declared as
 * methods so that a `NotificationChannel`, whose arguments are the event and
 * the delivery row, assigns to the entry.
 *
 * `name` is one of the channel names the vocabulary already lists
 * (`notificationChannelSchema`) — the column `notification_deliveries.channel`
 * and the delivery feed's contract carry it — that no core channel takes.
 */
export interface NotificationChannelContribution {
  /** The channel's name: a value of `notificationChannelSchema` no core channel has. */
  readonly name: string;
  /**
   * Whether the channel takes this event: consulted before any delivery row
   * is written, so a channel that answers `false` gets no row. Left out, the
   * channel takes every event. `event` is the `NotificationEvent`, `db` the
   * caller's database handle.
   */
  participates?(event: unknown, db: unknown): Promise<boolean>;
  /** Dispatch one committed delivery row (`NotificationDeliveryRecord`) with the caller's handle. */
  deliver(delivery: unknown, db: unknown): Promise<void>;
}

/**
 * The notification channels a loaded EE module adds. Unregistered or empty
 * (community, or a module that adds none): every fire point delivers to the
 * core channels only. The reader is `defaultChannels()` in `@matchwire/db`,
 * the default of every fire point's `channels` argument, which composes the
 * bundle after the core channels on each call and refuses a bundle whole on
 * an entry it cannot take.
 */
export const notificationChannelBundleSlot: ExtensionBundleSlot<NotificationChannelContribution> =
  declareExtensionSlot("notification-channels");
