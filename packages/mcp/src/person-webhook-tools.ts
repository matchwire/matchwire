import {
  createPersonWebhookEndpoint,
  deletePersonWebhookEndpoint,
  listPersonWebhookDeliveriesPage,
  listPersonWebhookEndpoints,
  type PersonWebhookDeliveryPageEntry,
  type PersonWebhookEndpointRecord,
  PersonWebhookEndpointRefusedError,
  rotatePersonWebhookEndpointSecret,
  UrlGuardError,
  updatePersonWebhookEndpoint,
} from "@matchwire/db";
import {
  type PersonWebhookDeliveryEntryOutput,
  personWebhookDeliveryEntrySchema,
  type PersonWebhookEndpointEntryOutput,
  personWebhookEndpointEntrySchema,
  personWebhookEndpointKindsSchema,
  URL_MAX_LENGTH,
  webhookDeliveryStatusSchema,
  webhookEndpointSecretSchema,
} from "@matchwire/schema";
import { z } from "zod";
import {
  DEFAULT_LIST_LIMIT,
  listCursorInput,
  listLimitInput,
  nextCursorOutput,
  LAST_PAGE_SENTENCE,
  pageFromArray,
} from "./pagination";
import { requireKnownPerson } from "./profile-tools";
import { CONNECTED_PERSON_ID, defineTool, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * Person-webhook MCP tools: the candidate agent's management surface for the
 * person's OWN outbound-webhook endpoints (`person_webhook_endpoints`) — the EE
 * edition's webhook tools mirrored onto the person axis, minus the job axis.
 * Every verb calls the `person-webhook-endpoints.ts` /
 * `person-webhook-delivery.ts` choke points; nothing here opens a new SQL write
 * path.
 *
 * **What contains the writes:** an endpoint sends the person's own activity
 * trail to an external URL. All four writes are decided by the
 * credential alone — the `notification:write` scope the person granted and
 * the persona binding (ADR-0105); compensation is the breaker, rotate, list
 * visibility, and the SSRF guard on every URL write.
 *
 * **Secrets are show-once**: only `create_person_webhook_endpoint` and
 * `rotate_person_webhook_endpoint_secret` return the `mw_whsec_*` value; the
 * entry schema cannot represent it.
 */

const INVALID_URL_MESSAGE =
  "invalid endpoint url: must be a well-formed public https URL (no http, no credentials, " +
  "no private/loopback addresses)";

/** ISO-string mirror of one endpoint row (compile pin: db type in, schema type out). */
function toPersonWebhookEndpointEntry(
  record: PersonWebhookEndpointRecord,
): PersonWebhookEndpointEntryOutput {
  return {
    id: record.id,
    personId: record.personId,
    url: record.url,
    kinds: record.kinds,
    active: record.active,
    autoDisabledAt: record.autoDisabledAt?.toISOString() ?? null,
    consecutiveFailures: record.consecutiveFailures,
    createdAt: record.createdAt.toISOString(),
  };
}

/** ISO-string mirror of one attempt-log row (compile pin). */
function toPersonWebhookDeliveryEntry(
  entry: PersonWebhookDeliveryPageEntry,
): PersonWebhookDeliveryEntryOutput {
  return {
    id: entry.id,
    endpointId: entry.endpointId,
    notificationDeliveryId: entry.notificationDeliveryId,
    status: entry.status,
    attempts: entry.attempts,
    lastAttemptAt: entry.lastAttemptAt?.toISOString() ?? null,
    lastStatusCode: entry.lastStatusCode,
    lastError: entry.lastError,
    createdAt: entry.createdAt.toISOString(),
  };
}

/** Re-wrap the choke points' typed refusals; anything else stays internal. */
function refusePersonWebhookErrors(error: unknown): never {
  if (error instanceof PersonWebhookEndpointRefusedError) {
    throw new ToolRefusedError(
      error.message,
      toolErrorPayloadFromDbError(error),
      error.reason === "endpoint_not_found"
        ? { key: "not_found", values: { resource: "webhook_endpoint" } }
        : undefined,
    );
  }
  if (error instanceof UrlGuardError) {
    throw new ToolRefusedError(INVALID_URL_MESSAGE, toolErrorPayloadFromDbError(error));
  }
  throw error;
}

const kindsInput = personWebhookEndpointKindsSchema
  .optional()
  .describe(
    `${personWebhookEndpointKindsSchema.description} Omit kinds to subscribe to all eligible ` +
      "kinds, including future ones. Do not send null. Only this person's notifications can arrive.",
  );

export const createPersonWebhookEndpointTool = defineTool({
  kind: "write",
  name: "create_person_webhook_endpoint",
  scope: "notification",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Register a personal outbound webhook endpoint",
  description:
    "Register a public HTTPS URL for the person's signed notification webhooks. Save the " +
    "signing secret now. It appears only once. Use rotate_person_webhook_endpoint_secret if " +
    "lost. URLs must be unique per person. Events can repeat or arrive out of order. Fetch " +
    "details through authenticated reads. Use update_person_webhook_endpoint to pause or " +
    "resume, including after repeated failures. Revoking the registering connection deletes " +
    "the endpoint.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    url: z
      .string()
      .min(1)
      .max(URL_MAX_LENGTH)
      .describe("Delivery target — a well-formed public https URL."),
    kinds: kindsInput,
  },
  outputSchema: {
    endpoint: personWebhookEndpointEntrySchema,
    secret: webhookEndpointSecretSchema,
  },
  async handler({ personId, url, kinds }, ctx) {
    await requireKnownPerson(ctx, personId);
    try {
      const { endpoint, secret } = await createPersonWebhookEndpoint(ctx.db, personId, {
        url,
        ...(kinds !== undefined && { kinds }),
        // The connection that registers the endpoint: the person's revocation
        // of it deletes the endpoint. A context without a client records none.
        registeredClientId: ctx.credential.oauthClientId ?? null,
        oauthAccessTokenId: ctx.credential.oauthAccessTokenId ?? null,
      });
      return { endpoint: toPersonWebhookEndpointEntry(endpoint), secret };
    } catch (error) {
      refusePersonWebhookErrors(error);
    }
  },
});

export const listPersonWebhookEndpointsTool = defineTool({
  kind: "read",
  name: "list_person_webhook_endpoints",
  scope: "notification",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "List the person's webhook endpoints",
  description:
    "List the person's webhook URLs, subscriptions and failures, newest first. Null kinds " +
    "means all candidate kinds. Use update_person_webhook_endpoint with active true to " +
    "resume after automatic shutdown. Signing secrets never appear. Use " +
    "rotate_person_webhook_endpoint_secret to replace a lost one. " +
    LAST_PAGE_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    limit: listLimitInput,
    cursor: listCursorInput,
  },
  outputSchema: {
    endpoints: z
      .array(personWebhookEndpointEntrySchema)
      .describe("One page of endpoints, newest first."),
    nextCursor: nextCursorOutput,
  },
  async handler({ personId, limit, cursor }, ctx) {
    const endpoints = await listPersonWebhookEndpoints(ctx.db, personId);
    const page = pageFromArray(endpoints, { limit, cursor, cursorKey: (row) => row.id });
    return { endpoints: page.items.map(toPersonWebhookEndpointEntry), nextCursor: page.nextCursor };
  },
});

export const updatePersonWebhookEndpointTool = defineTool({
  kind: "write",
  name: "update_person_webhook_endpoint",
  scope: "notification",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Update a personal webhook endpoint",
  description:
    "Patch one of the person's endpoints: url (re-guarded: public https only, unique per " +
    "person), kinds (null = all candidate-receivable kinds), and/or active. PATCH " +
    "semantics: omitted fields are preserved; provide at least one. Setting active: true " +
    "re-enables an auto-disabled endpoint and resets its failure counter. Nonexistent and " +
    "other people's endpoints refuse identically.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    endpointId: z.uuid().describe("Endpoint ID from list_person_webhook_endpoints endpoints[].id."),
    url: z
      .string()
      .min(1)
      .max(URL_MAX_LENGTH)
      .optional()
      .describe("New delivery target — re-guarded on change."),
    kinds: personWebhookEndpointKindsSchema
      .nullable()
      .optional()
      .describe(
        "Omit kinds to keep the saved filter. Send null to subscribe to all eligible kinds, " +
          "including future ones. To replace the filter, send one or more current choices. " +
          "Resending counter_request_received rejects the entire update.",
      ),
    active: z
      .boolean()
      .optional()
      .describe("true re-activates (clears auto-disable state); false pauses delivery."),
  },
  outputSchema: {
    endpoint: personWebhookEndpointEntrySchema,
  },
  async handler({ personId, endpointId, url, kinds, active }, ctx) {
    await requireKnownPerson(ctx, personId);
    try {
      const endpoint = await updatePersonWebhookEndpoint(ctx.db, personId, {
        endpointId,
        patch: {
          ...(url !== undefined && { url }),
          ...(kinds !== undefined && { kinds }),
          ...(active !== undefined && { active }),
        },
      });
      return { endpoint: toPersonWebhookEndpointEntry(endpoint) };
    } catch (error) {
      refusePersonWebhookErrors(error);
    }
  },
});

export const rotatePersonWebhookEndpointSecretTool = defineTool({
  kind: "write",
  name: "rotate_person_webhook_endpoint_secret",
  scope: "notification",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Rotate a personal webhook endpoint's signing secret",
  description:
    "Mint a NEW mw_whsec_* signing secret for one of the person's endpoints and return it " +
    "ONCE. The old secret stops signing immediately, so update the consumer's verifier " +
    "with the returned value right away. Use after a suspected leak or when the stored " +
    "secret was lost. A new secret does not turn the endpoint on: " +
    "update_person_webhook_endpoint turns it on or off, and turns back on one that was " +
    "stopped after repeated failures.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    endpointId: z.uuid().describe("Endpoint ID from list_person_webhook_endpoints endpoints[].id."),
  },
  outputSchema: {
    endpoint: personWebhookEndpointEntrySchema,
    secret: webhookEndpointSecretSchema,
  },
  async handler({ personId, endpointId }, ctx) {
    await requireKnownPerson(ctx, personId);
    try {
      const { endpoint, secret } = await rotatePersonWebhookEndpointSecret(
        ctx.db,
        personId,
        endpointId,
      );
      return { endpoint: toPersonWebhookEndpointEntry(endpoint), secret };
    } catch (error) {
      refusePersonWebhookErrors(error);
    }
  },
});

export const deletePersonWebhookEndpointTool = defineTool({
  kind: "write",
  name: "delete_person_webhook_endpoint",
  scope: "notification",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Delete a personal webhook endpoint",
  description:
    "Remove one of the person's endpoints permanently: delivery stops, its attempt log is " +
    "removed with it, and its secret is gone (the notification event log itself is " +
    "unaffected). To pause instead, use update_person_webhook_endpoint { active: false }.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    endpointId: z.uuid().describe("Endpoint ID from list_person_webhook_endpoints endpoints[].id."),
  },
  outputSchema: {
    deleted: z.literal(true).describe("The endpoint no longer exists."),
    endpointId: z.uuid().describe("ID of the removed endpoint."),
  },
  async handler({ personId, endpointId }, ctx) {
    await requireKnownPerson(ctx, personId);
    try {
      await deletePersonWebhookEndpoint(ctx.db, personId, endpointId);
      return { deleted: true as const, endpointId };
    } catch (error) {
      refusePersonWebhookErrors(error);
    }
  },
});

export const listPersonWebhookDeliveriesTool = defineTool({
  kind: "read",
  name: "list_person_webhook_deliveries",
  scope: "notification",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "List personal webhook delivery attempts",
  description:
    "List webhook delivery attempts to the person's endpoints, newest first. Filter by " +
    "endpointId or status. Another person's endpoint returns nothing. Match " +
    "notificationDeliveryId to deliveryId in the event. Check the attempt count and latest " +
    "transport result. A permanent 4xx or exhausted retries means failed. No response body " +
    "is stored or returned. " +
    LAST_PAGE_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    limit: listLimitInput,
    cursor: listCursorInput,
    endpointId: z
      .uuid()
      .optional()
      .describe(
        "Endpoint ID from list_person_webhook_endpoints endpoints[].id to filter attempts.",
      ),
    status: webhookDeliveryStatusSchema.optional().describe("Restrict to one attempt status."),
  },
  outputSchema: {
    deliveries: z
      .array(personWebhookDeliveryEntrySchema)
      .describe("Delivery attempts, newest first."),
    nextCursor: nextCursorOutput,
  },
  async handler({ personId, limit, cursor, endpointId, status }, ctx) {
    // A malformed token throws `InvalidCursorError` before the page
    // transaction opens; `registerProductTool` maps it to the shared stable
    // invalid-cursor refusal, so no catch is needed here.
    const page = await listPersonWebhookDeliveriesPage(ctx.db, personId, {
      limit: limit ?? DEFAULT_LIST_LIMIT,
      ...(cursor !== undefined && { cursor }),
      ...(endpointId !== undefined && { endpointId }),
      ...(status !== undefined && { status }),
    });
    return {
      deliveries: page.entries.map(toPersonWebhookDeliveryEntry),
      nextCursor: page.nextCursor,
    };
  },
});
