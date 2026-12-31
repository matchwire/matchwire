import {
  CANDIDATE_NOTIFICATION_PREFERENCE_KINDS,
  type CandidateNotificationPreferenceKind,
  isSmsNotificationKind,
  NOTIFICATION_EXTERNAL_CHANNELS,
  type NotificationExternalChannel,
} from "@matchwire/schema";
import { UrlGuardError } from "@matchwire/vc";
import { data } from "react-router";
import { isMailerConfigured } from "../auth/mailer.server";
import { getInstance } from "../i18n/i18next.server";
import { loadPhoneView } from "../phone.server";
import {
  PUSH_ENDPOINT_MAX_LENGTH,
  PUSH_KEY_MAX_LENGTH,
  PUSH_USER_AGENT_MAX_LENGTH,
  isPushConfigured,
  loadNotificationPreferences,
  loadPushSubscriptions,
  removePushSubscriptionForPerson,
  registerPushSubscriptionForPerson,
  saveNotificationPreference,
  vapidPublicKey,
} from "../notification-preferences.server";
import { guardRead, guardTransport } from "../lib/transport-failure";
import { requireCandidateSession } from "../session.server";
import type { Route } from "./+types/api-settings-notifications";

/**
 * The settings modal's notifications tab wire: the kind×channel preference
 * matrix and the per-browser Web Push subscriptions, read by the modal's
 * keyed fetcher and written with `_action`-discriminated fetcher posts
 * (the `NotificationsSettings` body). An unconfigured mailer (SMTP unset)
 * reports itself honestly; an unconfigured push channel (VAPID unset) is
 * simply absent from the rendered table — `pushConfigured` stays in the
 * payload as the body's render gate. Web Push registration stays an
 * explicit per-browser action — the service worker registers and the
 * permission prompt fires only on the person's click, never on app load.
 * No default export: this is wire, never a rendered page.
 */
export async function loader({ request }: Route.LoaderArgs) {
  const session = await requireCandidateSession(request);
  const allPreferences = await loadNotificationPreferences(session.personId);
  const preferences = Object.fromEntries(
    CANDIDATE_NOTIFICATION_PREFERENCE_KINDS.map((kind) => [kind, allPreferences[kind]]),
  ) as Record<CandidateNotificationPreferenceKind, Record<NotificationExternalChannel, boolean>>;
  const pushConfigured = isPushConfigured();
  const subscriptionRows = pushConfigured ? await loadPushSubscriptions(session.personId) : [];
  // Hide SMS when unavailable. Send only the phone state. A number verified for
  // authentication alone needs contact consent before it can receive notifications
  // (D-012).
  const phoneView = await loadPhoneView(session.personId);
  const smsPhone =
    phoneView.phone === null ? "none" : phoneView.contactUse ? "contact" : "auth_only";
  return {
    preferences,
    emailConfigured: isMailerConfigured(),
    pushConfigured,
    smsConfigured: phoneView.smsConfigured,
    smsPhone,
    // The VAPID PUBLIC key is not a secret (it rides every subscription
    // request by protocol design) — the private key never leaves the env.
    vapidPublicKey: pushConfigured ? vapidPublicKey() : null,
    subscriptions: subscriptionRows.map((row) => ({
      id: row.id,
      endpoint: row.endpoint,
      userAgent: row.userAgent,
      createdAt: row.createdAt.toISOString(),
      lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
      disabledAt: row.disabledAt?.toISOString() ?? null,
    })),
  };
}

function isPreferenceKind(value: unknown): value is CandidateNotificationPreferenceKind {
  return (
    typeof value === "string" &&
    (CANDIDATE_NOTIFICATION_PREFERENCE_KINDS as readonly string[]).includes(value)
  );
}

function isExternalChannel(value: unknown): value is NotificationExternalChannel {
  return (
    typeof value === "string" &&
    (NOTIFICATION_EXTERNAL_CHANNELS as readonly string[]).includes(value)
  );
}

/** Push subscription fields are opaque protocol strings — bound, non-empty. */
function isSubscriptionField(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength;
}

export async function action({ request, context }: Route.ActionArgs) {
  const session = await requireCandidateSession(request);
  const { t } = getInstance(context);
  const form = await request.formData();
  const actionKind = form.get("_action");

  if (actionKind === "set") {
    const kind = form.get("kind");
    const channel = form.get("channel");
    const enabled = form.get("enabled");
    if (
      !isPreferenceKind(kind) ||
      !isExternalChannel(channel) ||
      (enabled !== "true" && enabled !== "false")
    ) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    // The save door consults the SMS canon by identity:
    // `isExternalChannel` widens with the vocabulary, so without this gate a
    // widening would silently open the inert sms cells to writes.
    if (channel === "sms" && !isSmsNotificationKind(kind)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    await saveNotificationPreference({
      personId: session.personId,
      kind,
      channel,
      enabled: enabled === "true",
    });
    // The saved cell is echoed so the tab can confirm the one completion.
    return { ok: true as const, set: { kind, channel } };
  }

  if (actionKind === "subscribe") {
    const endpoint = form.get("endpoint");
    const p256dh = form.get("p256dh");
    const auth = form.get("auth");
    if (
      !isPushConfigured() ||
      !isSubscriptionField(endpoint, PUSH_ENDPOINT_MAX_LENGTH) ||
      !endpoint.startsWith("https://") ||
      !isSubscriptionField(p256dh, PUSH_KEY_MAX_LENGTH) ||
      !isSubscriptionField(auth, PUSH_KEY_MAX_LENGTH)
    ) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    const userAgent = request.headers.get("user-agent");
    try {
      await registerPushSubscriptionForPerson({
        personId: session.personId,
        endpoint,
        p256dh,
        auth,
        ...(userAgent !== null && { userAgent: userAgent.slice(0, PUSH_USER_AGENT_MAX_LENGTH) }),
      });
    } catch (error) {
      // The choke's SSRF guard (private/loopback endpoint) is a client
      // input problem — 400, never a 500.
      if (error instanceof UrlGuardError) {
        return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
      }
      throw error;
    }
    return { ok: true as const };
  }

  if (actionKind === "unsubscribe") {
    const endpoint = form.get("endpoint");
    if (!isSubscriptionField(endpoint, PUSH_ENDPOINT_MAX_LENGTH)) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    // Person-scoped and idempotent: a foreign endpoint is a silent no-op.
    await removePushSubscriptionForPerson({
      personId: session.personId,
      endpoint,
    });
    return { ok: true as const };
  }

  return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
}

/** A read cut off before the server's answer stays in the tab that reads it (D-295). */
export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {
  return guardRead(serverLoader);
}

/** A send cut off before the server's verdict stays in the tab (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
