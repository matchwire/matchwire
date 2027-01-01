import { getDb, getOrgMembership } from "@matchwire/db";
import {
  type AddedNotificationSettingsRow,
  addedStaffNotificationSettingsRowsFor,
  NOTIFICATION_EXTERNAL_CHANNELS,
  type NotificationExternalChannel,
  type StaffNotificationPreferenceKind,
  staffNotificationPreferenceRowsFor,
} from "@matchwire/schema";
import { UrlGuardError } from "@matchwire/vc";
import { data } from "react-router";
import { isMailerConfigured } from "../auth/mailer.server";
import { getInstance, getLocale } from "../i18n/i18next.server";
import {
  PUSH_ENDPOINT_MAX_LENGTH,
  PUSH_KEY_MAX_LENGTH,
  PUSH_USER_AGENT_MAX_LENGTH,
  isPushConfigured,
  loadAddedNotificationPreferences,
  loadNotificationPreferences,
  loadPushSubscriptions,
  registerPushSubscriptionForPerson,
  removePushSubscriptionForPerson,
  saveNotificationPreference,
  vapidPublicKey,
} from "../notification-preferences.server";
import { requireStaffSession, type StaffSession } from "../staff-session.server";
import { guardRead, guardTransport } from "../lib/transport-failure";
import type { Route } from "./+types/api-org-settings-notifications";

/**
 * The STAFF settings modal's notifications tab wire: the staff
 * kind×channel preference matrix — whose ROW SET is per-person (role,
 * `staffNotificationPreferenceRowsFor`) — and the
 * per-browser Web Push subscriptions, in the candidate wire's exact
 * `_action` vocabulary (`set`/`subscribe`/`unsubscribe`) over the staff
 * session's person (the preference chokes are person-keyed and
 * realm-neutral). The loader and the `set` refusal consult the SAME pure
 * function, so the UI and the server cannot hold different truths: a kind
 * outside this person's visible rows is a typed 400. The lines a loaded EE
 * module added follow the core rows under the same rule; the browser's copy of
 * the vocabulary never has them, so the loader sends their names.
 * An unconfigured mailer reports itself honestly; an unconfigured push
 * channel (VAPID unset) is absent from the rendered table. No default
 * export: this is wire, never a rendered page.
 */

/** The visible rows for this staff member — the ONE render/refusal truth. */
async function visibleRows(session: StaffSession): Promise<{
  rows: ReadonlyArray<StaffNotificationPreferenceKind>;
  added: ReadonlyArray<AddedNotificationSettingsRow>;
}> {
  const context = { organizationId: session.organizationId };
  const membership = await getOrgMembership(getDb(), context, { personId: session.personId });
  // A staff session without a membership row is structurally out of band —
  // fail closed to zero rows (the action refuses every set identically).
  if (membership === null) return { rows: [], added: [] };
  return {
    rows: staffNotificationPreferenceRowsFor({ role: membership.role }),
    added: addedStaffNotificationSettingsRowsFor({ role: membership.role }),
  };
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const session = await requireStaffSession(request);
  const { rows, added } = await visibleRows(session);
  const allPreferences = await loadNotificationPreferences(session.personId);
  const preferences = Object.fromEntries(
    rows.map((kind) => [kind, allPreferences[kind]]),
  ) as Record<StaffNotificationPreferenceKind, Record<NotificationExternalChannel, boolean>>;
  const addedPreferences = await loadAddedNotificationPreferences(session.personId);
  const locale = getLocale(context);
  const pushConfigured = isPushConfigured();
  const subscriptionRows = pushConfigured ? await loadPushSubscriptions(session.personId) : [];
  return {
    rows,
    preferences,
    addedRows: added.map(({ key, label }) => ({
      key,
      label: label[locale],
      email: addedPreferences[key]?.email === true,
      push: addedPreferences[key]?.push === true,
    })),
    emailConfigured: isMailerConfigured(),
    pushConfigured,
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
  const session = await requireStaffSession(request);
  const { t } = getInstance(context);
  const form = await request.formData();
  const actionKind = form.get("_action");

  if (actionKind === "set") {
    const kind = form.get("kind");
    const channel = form.get("channel");
    const enabled = form.get("enabled");
    // The refusal reads the SAME row function as the loader: a role-foreign
    // kind is a client problem, never a save (the UI is guidance; the
    // server is the gate).
    const { rows, added } = await visibleRows(session);
    const isAdded = added.some(({ key }) => key === kind);
    if (
      typeof kind !== "string" ||
      !(isAdded || (rows as readonly string[]).includes(kind)) ||
      !isExternalChannel(channel) ||
      (enabled !== "true" && enabled !== "false")
    ) {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    // The staff face has no SMS surface at all: `isExternalChannel`
    // widens with the vocabulary, so without this gate a widening would open
    // sms cells to staff writes that nothing delivers.
    if (channel === "sms") {
      return data({ error: t("common:error.invalidSubmission") }, { status: 400 });
    }
    await saveNotificationPreference({
      personId: session.personId,
      ...(isAdded ? { addedRow: kind } : { kind: kind as StaffNotificationPreferenceKind }),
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

/** A send cut off before the server's verdict stays in the face (D-248). */
export async function clientAction({ serverAction }: Route.ClientActionArgs) {
  return guardTransport(serverAction);
}
