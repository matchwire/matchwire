import { additionStore } from "./addition-store";
import type { NotificationKindSend } from "./notification-kind-send";

/**
 * The notification kinds added beside the core ones, kept in the shared cell
 * of ./addition-store.ts under this vocabulary's own key: put once, at boot,
 * and fixed from the first read on, because the validators that embed the
 * composed vocabulary resolve it once and keep what they resolved.
 *
 * This file holds the store and nothing about what an addition means; the
 * checks that make an entry valid live with the vocabulary in
 * ./notification.ts.
 */

/** One added kind, as kept: every field already checked and in a fixed order. */
export interface StoredNotificationKindAddition {
  readonly kind: string;
  readonly workClass: string;
  readonly subjectKind: string;
  readonly description: string;
  readonly subjectDescription?: string;
  readonly displayName: Readonly<Record<string, string>>;
  readonly send?: NotificationKindSend;
}

function deepFrozenCopy<Value>(value: Value): Value {
  if (typeof value !== "object" || value === null) return value;
  return Object.freeze(
    Object.fromEntries(Object.entries(value).map(([key, field]) => [key, deepFrozenCopy(field)])),
  ) as Value;
}

const store = additionStore<StoredNotificationKindAddition>(
  Symbol.for("matchwire.schema.notification-kinds.v1"),
  deepFrozenCopy,
  "The notification kinds were already read in this process, so the kinds added beside the " +
    "core ones can no longer change: validators that embed the vocabulary keep what they " +
    "first resolved. Add them once, at boot, before anything validates or lists a kind.",
);

/** The additions, and from this call on they are fixed. */
export function readNotificationKindAdditions(): readonly StoredNotificationKindAddition[] {
  return store.read();
}

/** Whether anything has read the composed vocabulary in this process yet. */
export function notificationKindAdditionsWereRead(): boolean {
  return store.wasRead();
}

/**
 * Put the additions. Before the first read they replace what was there; after
 * it, the same additions again change nothing and different ones throw.
 */
export function putNotificationKindAdditions(
  additions: readonly StoredNotificationKindAddition[],
): void {
  store.put(additions);
}
