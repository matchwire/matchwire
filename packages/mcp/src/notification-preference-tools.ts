import {
  getEffectiveNotificationPreferences,
  hasActivePushSubscription,
  isEmailChannelConfigured,
  isPushChannelConfigured,
  setNotificationPreference,
  withTransaction,
} from "@matchwire/db";
import {
  CANDIDATE_NOTIFICATION_PREFERENCE_KINDS,
  type CandidateNotificationPreferenceKind,
  isSmsNotificationKind,
  NOTIFICATION_EXTERNAL_CHANNELS,
  type NotificationExternalChannel,
} from "@matchwire/schema";
import { isSmsConfigured } from "@matchwire/sms";
import { z } from "zod";
import { FIRST_MOVE_ANCHOR } from "./guidance";
import { requireKnownPerson } from "./profile-tools";
import { CONNECTED_PERSON_ID, defineTool, ToolRefusedError } from "./tool";

/**
 * The person's own notification-settings surface: the kind × channel
 * preference matrix the settings modal edits, read here through the same
 * `@matchwire/db` choke point (`getEffectiveNotificationPreferences`).
 *
 * - **Effective values, never rows.** A `notification_preferences` row is an
 *   EXPLICIT override of one default cell (ADR-0068), so the row set alone
 *   answers no question an agent can act on. The choke point folds the
 *   overrides over `NOTIFICATION_PREFERENCE_DEFAULTS` and that fold is what
 *   goes on the wire — a cell nobody ever touched reads the value delivery
 *   will actually use.
 * - **The candidate projection, not the full vocabulary.** The matrix is
 *   narrowed to `CANDIDATE_NOTIFICATION_PREFERENCE_KINDS`, the same narrowing
 *   the web settings tab applies: a kind with no candidate-side issuer, or one
 *   addressed only to hiring-side job owners, is a switch that cannot change
 *   anything the signed-in person receives. Offering it over MCP would
 *   persist an override that never fires.
 * - **Channel reality rides along.** A `push: true` cell reaches nobody while
 *   the deployment has no VAPID keys, or while the person has registered no
 *   browser — the two facts the web tab renders as a disabled column and an
 *   OFF toggle. The predicates are the delivery channels' OWN
 *   (`isEmailChannelConfigured`, `isPushChannelConfigured`,
 *   `hasActivePushSubscription`), never re-implemented here, so the read
 *   cannot drift from what `participates` will decide.
 * - **No device identifier leaves.** Web Push subscriptions are identified by
 *   an `endpoint` URL that names one browser on one machine; the only signal
 *   an agent can act on is whether ANY live registration exists, so that is
 *   the only thing returned. Registering and removing a browser stay the
 *   person's own actions on the settings screen — the key material is minted
 *   by the browser and cannot be produced from this side at all.
 * - **The write is decided by the credential alone** (scope + persona binding,
 *   ADR-0105), like every other candidate self-setting write. Muting a channel
 *   is not counterpart-invisible the way a purely private preference is: a
 *   muted channel leaves NO `notification_deliveries` row, because
 *   `participates` is consulted before the per-channel row is written
 *   (ADR-0068), and the employer arm of the delivery read narrows by
 *   organization with no recipient pin — so the absence is legible on a read
 *   an employer already holds.
 */

/** One cell of the matrix: the value in force for a kind on one external channel. */
const preferenceCellOutput = z
  .boolean()
  .describe(
    "The value in force for this kind on this channel: the person's explicit choice where " +
      "they made one, the platform default everywhere else.",
  );

/**
 * kind → channel → effective value. Both axes are projected off the closed
 * vocabularies rather than restated, so a kind entering the candidate
 * settings surface, or a new external channel, reaches the wire with them.
 */
const preferenceMatrixOutput = z
  .record(
    z.enum(CANDIDATE_NOTIFICATION_PREFERENCE_KINDS),
    z.record(z.enum(NOTIFICATION_EXTERNAL_CHANNELS), preferenceCellOutput),
  )
  .describe(
    "The effective preference matrix, one entry per notification kind this person can " +
      "receive, each carrying one value per external channel. Kinds that only a " +
      "hiring-side reader receives are absent by construction, not set to false. The sms " +
      "cell is live only on interview_reminder — every other kind's sms cell is inert and " +
      "not writable.",
  );

/** What the external channels can actually do for this person right now. */
const channelStateOutput = z
  .object({
    email: z.object({
      configured: z
        .boolean()
        .describe("Whether this deployment has an outgoing mail channel set up at all."),
    }),
    push: z.object({
      configured: z.boolean().describe("Whether this deployment has Web Push keys set up at all."),
      subscribed: z
        .boolean()
        .describe(
          "Whether the person has at least one live browser registration. False means no " +
            "Web Push message can reach them no matter what the matrix says.",
        ),
    }),
    sms: z.object({
      configured: z
        .boolean()
        .describe(
          "Whether this deployment has an SMS tap set up at all. Delivery additionally " +
            "requires a verified phone number registered for contact use — an auth-only " +
            "number is never texted.",
        ),
    }),
  })
  .describe(
    "Delivery reality per channel, independent of the matrix: a true cell above still " +
      "reaches nobody when its channel is unconfigured or has no live registration.",
  );

export const getNotificationPreferencesTool = defineTool({
  kind: "read",
  name: "get_notification_preferences",
  scope: "notification",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Get the person's notification preferences",
  description:
    "Read the person's notification settings and available channels. " +
    FIRST_MOVE_ANCHOR +
    " this before editing. Each candidate notification kind shows effective email, push and " +
    "sms choices including defaults. Only interview_reminder uses sms. Check configured on " +
    "each channel. Push also requires push.subscribed. Only the person can register or " +
    "remove a browser in settings. Device identifiers stay private.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    preferences: preferenceMatrixOutput,
    channels: channelStateOutput,
  },
  async handler({ personId }, ctx) {
    const effective = await getEffectiveNotificationPreferences(ctx.db, personId);
    const preferences = {} as Record<
      CandidateNotificationPreferenceKind,
      Record<NotificationExternalChannel, boolean>
    >;
    for (const kind of CANDIDATE_NOTIFICATION_PREFERENCE_KINDS) {
      preferences[kind] = { ...effective[kind] };
    }
    // The delivery channel's OWN predicate, on the caller's db handle, so this
    // read cannot answer differently from what `participates` will decide at
    // publish time. (Its own transaction, not the fold's — two snapshots where
    // publish takes one, which is honest for a settings read and would not be
    // for a delivery decision.)
    const subscribed = await withTransaction(ctx.db, async (tx) =>
      hasActivePushSubscription(tx, personId),
    );
    return {
      personId,
      preferences,
      channels: {
        email: { configured: isEmailChannelConfigured() },
        push: { configured: isPushChannelConfigured(), subscribed },
        sms: { configured: isSmsConfigured() },
      },
    };
  },
});

export const setNotificationPreferenceTool = defineTool({
  kind: "write",
  name: "set_notification_preference",
  scope: "notification",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Set one notification preference",
  description:
    "Set ONE cell of the person's preference matrix: a single notification kind on a " +
    "single external channel, on or off. Read get_notification_preferences first. It " +
    "names the kinds this person can receive and whether the channel can deliver at all. " +
    "The stored value is an explicit choice and outlives any later change to the platform " +
    "default, so writing the current default is meaningful rather than a no-op. A kind " +
    "outside what a candidate receives, or a channel outside email, push and sms, refuses " +
    "with zero writes. The sms channel accepts only the kinds it actually serves " +
    "(interview_reminder): an sms cell on any other kind refuses with zero writes too.",
  annotations: {
    readOnlyHint: false,
    // Upsert: the second write onward UPDATEs the existing cell in place;
    // `false` is reserved for purely additive writes, so it declares `true`.
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    kind: z
      .enum(CANDIDATE_NOTIFICATION_PREFERENCE_KINDS)
      .describe("Which notification kind this cell is about."),
    channel: z
      .enum(NOTIFICATION_EXTERNAL_CHANNELS)
      .describe("Which external channel this cell is about."),
    enabled: z.boolean().describe("The value to store for this cell."),
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    kind: z.enum(CANDIDATE_NOTIFICATION_PREFERENCE_KINDS),
    channel: z.enum(NOTIFICATION_EXTERNAL_CHANNELS),
    enabled: z.boolean().describe("The stored value after the call."),
  },
  async handler({ personId, kind, channel, enabled }, ctx) {
    await requireKnownPerson(ctx, personId);
    // The save door consults the SMS canon by identity: the input
    // enums widen with the vocabulary, so without this gate a vocabulary
    // widening would silently open inert cells to writes.
    if (channel === "sms" && !isSmsNotificationKind(kind)) {
      throw new ToolRefusedError(
        "the sms channel serves only the interview reminder — this kind's sms cell is inert",
        { code: "refused", reason: "sms_kind_not_served" },
      );
    }
    // The single writer of the table (ADR-0101's choke registration): the
    // upsert anchor is the cell, so a second write for the same cell updates
    // in place rather than growing a second override.
    await setNotificationPreference(ctx.db, { personId, kind, channel, enabled });
    return { personId, kind, channel, enabled };
  },
});
