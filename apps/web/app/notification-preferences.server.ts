import {
  type EffectiveNotificationPreferences,
  getAddedNotificationPreferences,
  getDb,
  getEffectiveNotificationPreferences,
  isPushChannelConfigured,
  listPushSubscriptionsForPerson,
  type PushSubscriptionListEntry,
  type RegisterPushSubscriptionInput,
  registerPushSubscription,
  removePushSubscription,
  type SetNotificationPreferenceInput,
  setNotificationPreference,
} from "@matchwire/db";

/**
 * Server tier for the notification-settings panel: thin wrappers over the `@matchwire/db` preference and
 * push-subscription choke points (ADR-0077 — loaders/actions call the choke points, never raw tables).
 */

export const PUSH_ENDPOINT_MAX_LENGTH = 2048;
export const PUSH_KEY_MAX_LENGTH = 512;
export const PUSH_USER_AGENT_MAX_LENGTH = 256;

export async function loadNotificationPreferences(
  personId: string,
): Promise<EffectiveNotificationPreferences> {
  return await getEffectiveNotificationPreferences(getDb(), personId);
}

/** The person's choices on the settings lines a loaded EE module added, by line key. */
export async function loadAddedNotificationPreferences(
  personId: string,
): ReturnType<typeof getAddedNotificationPreferences> {
  return await getAddedNotificationPreferences(getDb(), personId);
}

export async function saveNotificationPreference(
  input: SetNotificationPreferenceInput,
): Promise<void> {
  await setNotificationPreference(getDb(), input);
}

/** VAPID env complete ⇒ the push column + subscription controls render. */
export function isPushConfigured(): boolean {
  return isPushChannelConfigured();
}

/** The PUBLIC VAPID key (protocol-public by design; the private key never leaves the env). */
export function vapidPublicKey(): string | null {
  return process.env.MW_VAPID_PUBLIC_KEY ?? null;
}

export async function loadPushSubscriptions(
  personId: string,
): Promise<PushSubscriptionListEntry[]> {
  return await listPushSubscriptionsForPerson(getDb(), personId);
}

export async function registerPushSubscriptionForPerson(
  input: RegisterPushSubscriptionInput,
): Promise<void> {
  await registerPushSubscription(getDb(), input);
}

export async function removePushSubscriptionForPerson(input: {
  personId: string;
  endpoint: string;
}): Promise<void> {
  await removePushSubscription(getDb(), input);
}
