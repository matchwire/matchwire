import {
  getPersonToken,
  listNotificationDeliveriesPage,
  type NotificationDeliveryPageEntry,
} from "@matchwire/db";
import {
  type NotificationDeliveryEntryOutput,
  notificationDeliveryEntrySchema,
  notificationKindMeaning,
  notificationKindSchema,
} from "@matchwire/schema";
import { z } from "zod";
import { isoDatetimeInput } from "./datetime";
import {
  DEFAULT_LIST_LIMIT,
  listCursorInput,
  listLimitInput,
  nextCursorOutput,
  LAST_PAGE_SENTENCE,
} from "./pagination";
import { employerViewer } from "./employer-viewer";
import { defineTool, NO_SUBJECT, type ToolContext } from "./tool";

/**
 * Notification MCP tools expose the ADR-0068 delivery log: the organization's
 * event stream as raw delivery rows, keyset-paginated with the shared list
 * convention. The explanation depends on the kind alone. Read content through
 * the matching authenticated read tools, so the disclosure gate stays
 * impossible to bypass (render-at-read).
 *
 * - **The narrowing is enforced in the handler and comes from the realm**
 *   (there is no input axis): a candidate-realm credential reads only the
 *   rows addressed to its own person as a candidate. An employer credential reads the rows
 *   belonging to its own organization, and of those the ones whose record
 *   exists for the staff member the credential is bound to — nobody, when it
 *   is bound to none (ADR-0149; the read composes the rule, this handler only
 *   says who reads). Every filter is forced from the credential, never taken
 *   from input. Because no acting person is named in
 *   the input, the wrapper's persona check has nothing to compare and the
 *   tool declares `NO_SUBJECT` — the realm-derived narrowing above
 *   is the whole of it, not a fallback for a missing declaration.
 * - **Reads log no impressions** — deliveries are themselves the exposure
 *   record (ADR-0068: a delivery row is a kind of impression), not ranked
 *   exposure to log again (ADR-0072 posture).
 */

/** Explain the kind only after the database selects the rows this reader can see. */
function toNotificationDeliveryEntry(
  entry: NotificationDeliveryPageEntry,
): NotificationDeliveryEntryOutput {
  return {
    id: entry.id,
    kind: entry.kind,
    kindMeaning: notificationKindMeaning(entry.kind),
    channel: entry.channel,
    addressedTo: entry.addressedTo,
    subjectKind: entry.subjectKind,
    subjectRef: entry.subjectRef,
    dedupeKey: entry.dedupeKey,
    occurredAt: entry.occurredAt.toISOString(),
  };
}

export const listNotificationDeliveriesTool = defineTool({
  kind: "read",
  name: "list_notification_deliveries",
  scope: "notification",
  realm: "both",
  subject: NO_SUBJECT,
  title: "List notification deliveries",
  description:
    "Poll notifications by kind or since a time, newest first. Only supported kinds appear. " +
    "kindMeaning explains in English what happened at the time of the notice. " +
    "For current details, use the opaque ref to read the subject separately. On a company's connection, use " +
    "get_pipeline_candidacy, get_employer_thread or get_job_posting for records the " +
    "connected staff member can see in that company. An unbound key reads as nobody. On a " +
    "person's connection, use get_selection, get_conversation or get_published_job_posting. " +
    "Candidates see only their candidate notices across companies. addressedTo identifies " +
    "the recipient (candidate or staff), never the sender. Older notices without a recorded " +
    "role have null and stay off the candidate list. " +
    LAST_PAGE_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    limit: listLimitInput,
    cursor: listCursorInput,
    kind: notificationKindSchema.optional().describe("Restrict to one notification kind."),
    since: isoDatetimeInput(
      "Only deliveries with occurredAt at or after this instant — ISO 8601, Z or ±hh:mm " +
        "offset accepted, compared as the denoted UTC instant.",
    ).optional(),
  },
  outputSchema: {
    deliveries: z
      .array(notificationDeliveryEntrySchema)
      .describe("Notification deliveries, newest first."),
    nextCursor: nextCursorOutput,
  },
  async handler({ limit, cursor, kind, since }, ctx) {
    const filters = {
      limit: limit ?? DEFAULT_LIST_LIMIT,
      ...(cursor !== undefined && { cursor }),
      ...(kind !== undefined && { kind }),
      ...(since !== undefined && { since: new Date(since) }),
    };
    // A malformed token throws `InvalidCursorError` before the page
    // transaction opens; `registerProductTool` maps it to the shared stable
    // invalid-cursor refusal, so no catch is needed here.
    const page = await listNotificationDeliveriesPage(ctx.db, {
      ...filters,
      ...(await notificationAudience(ctx)),
    });
    return {
      deliveries: page.entries.map(toNotificationDeliveryEntry),
      nextCursor: page.nextCursor,
    };
  },
});

/** Both reads derive the same audience. A missing candidate still follows
 * the normal query path with a token that matches nobody. */
export async function notificationAudience(ctx: ToolContext) {
  const { personId, realm } = ctx.credential;
  if (realm === "employer")
    return { organizationId: employerViewer(ctx.viewer).organizationId, reader: { personId } };
  const token = personId === null ? null : await getPersonToken(ctx.db, personId);
  return { candidateRecipientToken: token ?? crypto.randomUUID() };
}
