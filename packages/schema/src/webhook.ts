import { isoDatetimeSchema } from "./iso-datetime";
import { z } from "zod";
import { writtenBy } from "./text-author";
import {
  CANDIDATE_NOTIFICATION_RECIPIENT_KINDS,
  coreNotificationKindSchema,
  coreNotificationSubjectKindSchema,
  type NotificationKind,
} from "./notification";
import { schemaVersionSchema } from "./version";

/**
 * Outbound-webhook vocabulary and MCP output contracts (ADR-0106): what
 * both webhook axes share — the delivery status and the show-once secret's
 * form — and the PERSON axis's own contracts. The JOB axis's contracts (the
 * endpoint kinds filter, the endpoint and delivery entries, the thin event
 * payload) are the EE module's.
 *
 * A person-axis webhook endpoint is a PERSON's MUTABLE egress configuration
 * (the `subscriptions` posture, never capture): where to POST signed thin
 * events about that person, which notification kinds to receive, and whether
 * delivery is active. Secrets are server-generated (`mw_whsec_*`), stored
 * retrievable for HMAC signing, and surfaced ONLY in the create/rotate
 * responses (show-once) — list/update projections never carry them.
 */

/** A delivery attempt log row's `status`, on either webhook axis — one attempt's lifecycle. */
export const webhookDeliveryStatusSchema = z
  .enum(["pending", "succeeded", "failed", "skipped_disabled"])
  .describe(
    'Webhook delivery status: "pending" (queued/being retried), "succeeded" (2xx), ' +
      '"failed" (permanent 4xx or retries exhausted), "skipped_disabled" (endpoint was ' +
      "inactive, auto-disabled or no longer subscribed to the kind at execution time).",
  );
export type WebhookDeliveryStatus = z.infer<typeof webhookDeliveryStatusSchema>;

/**
 * The kinds filter stored on a PERSON-axis endpoint
 * (`person_webhook_endpoints`): a non-empty subset of the kinds a candidate
 * recipient can ever receive ({@link CANDIDATE_NOTIFICATION_RECIPIENT_KINDS},
 * derived — a staff-only kind is refused `kind_not_candidate_receivable`
 * rather than silently subscribed), or `null` = subscribe to ALL
 * candidate-receivable kinds (including future additive ones). The delivery
 * fan-out's recipient pin (only the person's own events) is the final
 * filter, so this gate may be generous without over-delivering.
 */
export const personWebhookEndpointKindsSchema = z
  .array(
    z.enum(CANDIDATE_NOTIFICATION_RECIPIENT_KINDS as [NotificationKind, ...NotificationKind[]], {
      error: "kind_not_candidate_receivable",
    }),
  )
  .min(1)
  .describe(
    "Non-empty subset of the candidate-receivable notification kinds to deliver; null/omitted = all candidate-receivable kinds. " +
      "Nothing publishes profile_view, recommendation, counter_request_received or " +
      "counter_request_resolved today, so an endpoint limited to them receives nothing.",
  );

/**
 * One PERSON-axis webhook endpoint as surfaced by the person-webhook MCP
 * tools (`person_webhook_endpoints`) — the job-axis
 * `webhookEndpointEntrySchema` (the EE module's) mirrored onto the person axis: the
 * owner is a person (no job axis), and the secret is deliberately
 * UNREPRESENTABLE here (show-once posture: it appears only in the
 * create/rotate responses). No `lastAttemptAt` ride-along either — attempt
 * evidence lives on `list_person_webhook_deliveries`, the read built for it.
 */
export const personWebhookEndpointEntrySchema = z
  .strictObject({
    id: z.uuid().describe("Endpoint ID for changing this webhook or viewing attempts."),
    personId: z.uuid().describe("Your own person ID as the owner of this webhook."),
    // unbounded-string: read mirror of a stored column — the create/update tool inputs (max 2048) own the ceiling.
    url: writtenBy("candidate", z.url()).describe(
      "The delivery target (https, public address — SSRF-guarded); unique per person.",
    ),
    kinds: personWebhookEndpointKindsSchema
      .nullable()
      .describe(
        "Subscribed candidate-receivable notification kinds; null = all candidate-receivable kinds.",
      ),
    active: z
      .boolean()
      .describe(
        "The person's own on/off switch for this endpoint, set with update_person_webhook_endpoint. " +
          "Auto-disable does not change it: active stays as the person set it, and autoDisabledAt " +
          "tells whether the endpoint is stopped. Deliveries go out only while active is true and " +
          "autoDisabledAt is null.",
      ),
    autoDisabledAt: isoDatetimeSchema()
      .nullable()
      .describe(
        "Set when consecutive permanent failures crossed the auto-disable threshold; " +
          "re-enable with update_person_webhook_endpoint { active: true }.",
      ),
    consecutiveFailures: z
      .number()
      .int()
      .min(0)
      .describe("Consecutive permanent delivery failures since the last success."),
    createdAt: isoDatetimeSchema().describe("When the endpoint was registered (ISO 8601, UTC)."),
  })
  .describe(
    "One person-axis outbound-webhook endpoint: the person's own egress configuration, " +
      "secret NEVER included — it is shown once at create/rotate time only.",
  );
export type PersonWebhookEndpointEntryOutput = z.infer<typeof personWebhookEndpointEntrySchema>;

/**
 * One PERSON-axis delivery-attempt log row surfaced by
 * `list_person_webhook_deliveries` (`person_webhook_deliveries`):
 * the job-axis `webhookDeliveryEntrySchema` (the EE module's) mirrored onto the person
 * axis — transport metadata only, no payload, no response body.
 */
export const personWebhookDeliveryEntrySchema = z
  .strictObject({
    id: z.uuid().describe("ID of this delivery attempt."),
    endpointId: z.uuid().describe("Endpoint ID for this delivery attempt."),
    notificationDeliveryId: z
      .uuid()
      .describe("Notification delivery ID, also sent as deliveryId in the webhook."),
    status: webhookDeliveryStatusSchema,
    attempts: z.number().int().min(0).describe("HTTP attempts made so far."),
    lastAttemptAt: isoDatetimeSchema()
      .nullable()
      .describe("When the newest attempt ran; null = not yet attempted."),
    lastStatusCode: z
      .number()
      .int()
      .nullable()
      .describe("The newest attempt's HTTP status; null on network errors / no attempt."),
    // unbounded-string: read mirror of a stored column — the recorder truncates at write time (LAST_ERROR_MAX_LENGTH).
    lastError: writtenBy("matchwire", z.string())
      .nullable()
      .describe("Truncated transport error text of the newest failure; never a response body."),
    createdAt: isoDatetimeSchema().describe("When the delivery was fanned out (ISO 8601, UTC)."),
  })
  .describe("One webhook delivery attempt with transport details only.");
export type PersonWebhookDeliveryEntryOutput = z.infer<typeof personWebhookDeliveryEntrySchema>;

/** The show-once secret material returned by create/rotate. */
export const webhookEndpointSecretSchema = writtenBy(
  "matchwire",
  z.string().regex(/^mw_whsec_[A-Za-z0-9_-]+$/),
).describe(
  "The endpoint's signing secret (mw_whsec_*) — shown ONCE in this response; store it " +
    "now. Verify deliveries by recomputing HMAC-SHA256 over '<t>.<body>' with it.",
);

/**
 * Version stamped on every PERSON-axis webhook event payload
 * (`schemaVersion`). Independent of the job axis's `WEBHOOK_EVENT_VERSION`
 * (the EE module's): the job-axis 1.1.0 is the version that
 * ADDED `jobId`, and a contract that carries no `jobId` must not claim it.
 */
export const PERSON_WEBHOOK_EVENT_VERSION = "1.0.0";

/**
 * The THIN person-axis webhook event payload: the job-axis
 * `webhookEventPayloadSchema` (the EE module's) with `jobId` DROPPED — a person's own
 * event stream has no job axis (endpoints belong to the person, not to a
 * job). Strict by construction: the payload-purity lock is that nothing
 * else CAN ride along (consumers re-fetch through their authenticated
 * credential, so the disclosure gate is never bypassed). Its kind and
 * subject kind are the core vocabularies: a kind a loaded module adds is
 * addressed to staff and never reaches a person's endpoint.
 */
export const personWebhookEventPayloadSchema = z
  .strictObject({
    schemaVersion: schemaVersionSchema,
    deliveryId: z.uuid().describe("The notification_deliveries row id (the event identity)."),
    kind: coreNotificationKindSchema,
    subject: z
      .strictObject({
        kind: coreNotificationSubjectKindSchema,
        ref: z.string().describe("What the event is about, by opaque reference only."),
      })
      .describe("The event subject — re-fetch detail through the authenticated read faces."),
    recipientToken: z
      .uuid()
      .describe(
        "The recipient's opaque subject_token (pseudonymous, never a person id) — always the endpoint owner's own token: only the person's own events reach their endpoints.",
      ),
    occurredAt: isoDatetimeSchema().describe("When the triggering event happened (ISO 8601, UTC)."),
  })
  .describe(
    "One outbound PERSON-axis webhook event: thin, PII-free — ids/refs/tokens only; " +
      "content renders behind the authenticated, disclosure-gated read faces. Deliberately " +
      "carries NO jobId (a person's event stream has no job axis).",
  );
export type PersonWebhookEventPayload = z.infer<typeof personWebhookEventPayloadSchema>;
