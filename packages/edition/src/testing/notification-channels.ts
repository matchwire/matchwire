import type { NotificationChannelContribution } from "../slots/notification-channels";

/** One call of the fake: which method the fire point called, with its two arguments. */
export interface OneNotificationChannelCall {
  readonly method: "participates" | "deliver";
  /** The event for `participates`, the delivery row for `deliver`. */
  readonly argument: unknown;
  readonly db: unknown;
}

/** What a caller may hand `oneNotificationChannel`: the name, and the two methods' behaviour. */
export interface OneNotificationChannelFields<Name extends string = string> {
  readonly name: Name;
  /** Left out, the fake takes every event. */
  readonly participates?: (event: unknown, db: unknown) => Promise<boolean>;
  /** Left out, the fake delivers nothing and resolves. */
  readonly deliver?: (delivery: unknown, db: unknown) => Promise<void>;
}

/**
 * The fake's shape, spelled without `@matchwire/schema`'s types — this
 * package does not depend on it. `@matchwire/db` checks from its side that
 * the fake still is a `NotificationChannel`: its typecheck assigns it to one,
 * and its integration lane fires a notification through it.
 */
export interface OneNotificationChannel<Name extends string = string>
  extends NotificationChannelContribution {
  /** The caller's name, kept as the literal it was written as, so the fake assigns to a narrower channel type. */
  readonly name: Name;
  participates(event: unknown, db: unknown): Promise<boolean>;
  deliver(delivery: unknown, db: unknown): Promise<void>;
  readonly calls: readonly OneNotificationChannelCall[];
}

/**
 * One notification channel to put in a bundle:
 * `[oneNotificationChannel({ name: "webhook" })]`. The name is the caller's: a
 * channel's name is one of the vocabulary's values no core channel takes, and
 * which value is free is `@matchwire/db`'s to know. `participates` and
 * `deliver` record `{ method, argument, db }` in `calls`, in call order, then
 * answer what the caller handed in — or, left out, `participates` answers
 * `true` and `deliver` resolves to nothing. Each call of this function returns
 * a new plain object with its own `calls`. The name's type is the literal the
 * caller wrote, so `@matchwire/db` can assign the fake to its own
 * `NotificationChannel`, whose name is one of the vocabulary's values.
 */
export function oneNotificationChannel<Name extends string>(
  fields: OneNotificationChannelFields<Name>,
): OneNotificationChannel<Name> {
  const calls: OneNotificationChannelCall[] = [];
  const participates = fields.participates ?? (async () => true);
  const deliver = fields.deliver ?? (async () => {});
  return {
    name: fields.name,
    async participates(event, db) {
      calls.push({ method: "participates", argument: event, db });
      return await participates(event, db);
    },
    async deliver(delivery, db) {
      calls.push({ method: "deliver", argument: delivery, db });
      await deliver(delivery, db);
    },
    calls,
  };
}
