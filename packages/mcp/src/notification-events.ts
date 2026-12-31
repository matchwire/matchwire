import { type NotificationPosition, pollNotificationEvents } from "@matchwire/db";
import { hasApiScope, notificationKindSchema, notificationKinds } from "@matchwire/schema";
import {
  CLIENT_CAPABILITIES_META_KEY,
  MissingRequiredClientCapabilityError,
  PROTOCOL_VERSION_META_KEY,
  ProtocolError,
  type ServerContext,
  type ServerExtension,
} from "@modelcontextprotocol/server";
import {
  EVENTS_EXTENSION_ID,
  EventsError,
  type PollEventsResult,
} from "@modelcontextprotocol/server/ext/events";
import { z } from "zod";
import { notificationAudience } from "./notification-tools";
import { recordMcpInternalFailure } from "./internal-failure";
import { seatRefusal, type ToolContext } from "./tool";

const positionSchema = z.strictObject({
  createdAt: z.iso.datetime({ precision: 6 }).refine((value) => !value.startsWith("0000")),
  id: z.guid(),
});

function encode(position: NotificationPosition) {
  return Buffer.from(JSON.stringify(position)).toString("base64url");
}

function decode(cursor: string) {
  try {
    const value = positionSchema.parse(
      JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
    );
    if (encode(value) === cursor) return value;
  } catch {
    // One refusal for invalid bytes, JSON and position.
  }
  throw new EventsError("invalidParams", "Invalid notification cursor");
}

export const pollParams = z.object({
  name: z.string().min(1).max(128),
  arguments: z.strictObject({ kind: notificationKindSchema.optional() }).optional(),
  cursor: z.string().min(1).max(256).nullish(),
  maxAgeMs: z.int().nonnegative().optional(),
  maxEvents: z.int().positive().optional(),
});

export function pollOptions(params: z.infer<typeof pollParams>) {
  if (params.name !== "notification")
    throw new EventsError("notFound", "Unknown event", { kind: "event" });
  return {
    position: params.cursor == null ? undefined : decode(params.cursor),
    limit: Math.min(params.maxEvents ?? 100, 100),
    maxAgeMs: params.maxAgeMs,
    kind: params.arguments?.kind,
  };
}

export function pollResult(
  page: Awaited<ReturnType<typeof pollNotificationEvents>>,
): PollEventsResult {
  return {
    resultType: "complete",
    cursor: encode(page.position),
    hasMore: page.hasMore,
    truncated: page.truncated,
    nextPollMs: 60000,
    events: page.entries.map(({ id, occurredAt, kind, subjectRef }) => ({
      eventId: id,
      name: "notification",
      timestamp: occurredAt.toISOString(),
      data: { kind, subjectRef },
    })),
  };
}

const currentRevision = z.object({ [PROTOCOL_VERSION_META_KEY]: z.literal("2026-07-28") });
const eventClient = z.object({
  [CLIENT_CAPABILITIES_META_KEY]: z.object({
    extensions: z.object({ [EVENTS_EXTENSION_ID]: z.object({}) }),
  }),
});

/** No lease or timer. Each HTTP request has its own credential and server. */
export function notificationEvents(caller: ToolContext): ServerExtension {
  async function authorize({ mcpReq: { envelope } }: ServerContext) {
    if (!currentRevision.safeParse(envelope).success)
      throw new ProtocolError(-32601, "Method not found");
    if (!eventClient.safeParse(envelope).success) {
      throw new MissingRequiredClientCapabilityError(
        { requiredCapabilities: { extensions: { [EVENTS_EXTENSION_ID]: {} } } },
        "Declare the Events extension",
      );
    }
    if (!hasApiScope(caller.credential.scopes, "notification:read"))
      throw new EventsError("forbidden", "Cannot read notifications");
    const refusal = await seatRefusal(caller, false, "notification:read");
    if (refusal?.code === "internal")
      throw new ProtocolError(-32603, "Could not verify membership");
    if (refusal) throw new EventsError("forbidden", "Cannot read notifications");
  }

  return {
    id: EVENTS_EXTENSION_ID,
    setup(ctx) {
      ctx.setRequestHandler(
        "events/list",
        { params: z.object({ cursor: z.null().optional() }) },
        async (_, request) => {
          await authorize(request);
          const kind = { type: "string", enum: notificationKinds() };
          return {
            resultType: "complete",
            events: [
              {
                name: "notification",
                description: "A new notice. Read its subject with the connected person's tools.",
                delivery: ["poll"],
                inputSchema: { type: "object", properties: { kind }, additionalProperties: false },
                payloadSchema: {
                  type: "object",
                  properties: { kind, subjectRef: { type: "string" } },
                  required: ["kind", "subjectRef"],
                  additionalProperties: false,
                },
              },
            ],
          };
        },
      );
      ctx.setRequestHandler("events/poll", { params: pollParams }, async (params, request) => {
        await authorize(request);
        const options = pollOptions(params);
        try {
          const audience = await notificationAudience(caller);
          return pollResult(await pollNotificationEvents(caller.db, { ...audience, ...options }));
        } catch (error) {
          recordMcpInternalFailure({ stage: "handler", error }, caller.captureException);
          throw new ProtocolError(-32603, "Could not read notifications");
        }
      });
    },
  };
}
