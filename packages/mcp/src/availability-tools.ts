import { isoDatetimeSchema } from "@matchwire/schema";
import {
  addAvailabilitySlot,
  AvailabilitySlotDateOrderError,
  AvailabilitySlotRefusedError,
  deleteAvailabilitySlot,
  getPersonInterviewLeadTime,
  getPersonTimeZone,
  listAvailabilitySlots,
  setPersonInterviewLeadTime,
  setPersonTimeZone,
  withTransaction,
} from "@matchwire/db";
import {
  type AvailabilitySlotOutput,
  type AvailabilitySlotWire,
  availabilitySlotWireSchema,
  DEFAULT_INTERVIEW_LEAD_TIME,
  interviewLeadTimeSchema,
  leadTimeBoundary,
  timeZoneSchema,
} from "@matchwire/schema";
import { z } from "zod";
import { isoDatetimeInput, isoDatetimeString } from "./datetime";
import { requireKnownPerson } from "./profile-tools";
import {
  listCursorInput,
  listLimitInput,
  nextCursorOutput,
  LAST_PAGE_SENTENCE,
  pageFromArray,
} from "./pagination";
import { CONNECTED_PERSON_ID, defineTool, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * Availability-slot MCP tools: the agent entry point for a PERSON's availability, whether a
 * candidate or an interviewing staff member: a connected agent reads the person's own calendar on ITS side and
 * writes real availability intervals here, over the SAME `@matchwire/db` choke points as the human panels
 * (`addAvailabilitySlot` / `listAvailabilitySlots` / `deleteAvailabilitySlot`) — nothing here touches
 * `availability_slots` directly (CHOKE_WRITE_PROTECTION, ADR-0101).
 *
 * - Writes carry `source: "agent"` — the "agent-entered" chip on BOTH panels (`/availability` and
 *   `/org/availability`) depends on that value alone.
 * - Both slot writes are decided by the credential alone (scope + persona binding, ADR-0105), the same
 *   posture as `update_candidate_profile` / `save_intent`; a nonexistent person refuses `not_found` before
 *   any write.
 * - All three are person-subject tools (`binding: "required"`, ADR-0105): an unbound explicit-scope key cannot
 *   reach them, and the binding compares person IDs only — it never looks at the realm.
 * - The database `Date` → ISO-string wire projection happens here; outputs speak `availabilitySlotWireSchema`.
 */

/** Shared purpose line defining what availability data is and is not used for. */
const AVAILABILITY_PURPOSE =
  "Availability slots are the person's own free-time windows: real date-time intervals, one " +
  "organization-wide list per person, used ONLY to narrow proposed interview slots. Their contents " +
  "are never disclosed to the other side (a candidate's slots are invisible to companies, an " +
  "interviewer's slots are invisible to candidates). Check the person's calendar on your side " +
  "before writing; matchwire never reads their calendar.";

/**
 * The short-notice period as `list_availability` tells it: the
 * same rule as `respond_interview_slot`,
 * because both describe one line — the person's own screen's filtering
 * predicate, which the entrusted coordinator also selects by.
 * The agent's parity (product canon §2, §5) is to READ that line here; it
 * never gates anything on it.
 */
const SHORT_NOTICE_SENTENCES =
  "leadTime defaults to one calendar day when null. Change it with " +
  "set_person_interview_lead_time. The boundary uses the saved zone or UTC. The screen " +
  "falls back to the device zone, so use set_person_time_zone to align them. With " +
  "availability, the screen filters out earlier or unavailable slots and the entrusted " +
  "coordinator answers only those that fit. Otherwise the screen shows all slots. This " +
  "never blocks respond_interview_slot. Follow the person's intent.";

/** The call-order instruction shared by the two writes. */
const CALL_ORDER_INSTRUCTION =
  "Before saving or deleting, call list_availability to check ongoing and upcoming slots.";

/** Seam refusals surface verbatim and are stable and non-leaky by construction. */
function rethrowRefusal(error: unknown): never {
  if (error instanceof AvailabilitySlotRefusedError) {
    throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error), {
      key: "not_found",
      values: { resource: error.reason === "person_not_found" ? "person" : "availability_slot" },
    });
  }
  if (error instanceof AvailabilitySlotDateOrderError) {
    throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
  }
  throw error;
}

/** ISO-string mirror of one slot row, compile-pinning database input to wire output. */
function toWireSlot(slot: AvailabilitySlotOutput): AvailabilitySlotWire {
  return {
    id: slot.id,
    personId: slot.personId,
    startsAt: slot.startsAt.toISOString(),
    endsAt: slot.endsAt.toISOString(),
    source: slot.source,
    createdAt: slot.createdAt.toISOString(),
  };
}

/** The dedup identity of an interval — the `(starts, ends)` epoch pair. */
function slotKey(startsAt: Date, endsAt: Date): string {
  return `${startsAt.getTime()}|${endsAt.getTime()}`;
}

const MAX_SLOTS_PER_SAVE = 20;

/**
 * Per-slot date order, enforced at the INPUT boundary (whole-call refusal
 * with zero writes — the choke's `AvailabilitySlotDateOrderError` must never
 * fire mid-loop). A `refineInput` ZodError represents a caller bug; its
 * issues are safe and name the offending index.
 */
const saveAvailabilityInputParser = z.object({
  slots: z.array(
    z
      .object({ startsAt: isoDatetimeString, endsAt: isoDatetimeString })
      .refine((slot) => Date.parse(slot.endsAt) > Date.parse(slot.startsAt), {
        message: "a slot must end after it starts",
        path: ["endsAt"],
      }),
  ),
});

export const saveAvailabilityTool = defineTool({
  kind: "write",
  name: "save_availability",
  scope: "intent",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Save availability slots",
  description:
    "Add private availability intervals as the person's connected agent. " +
    CALL_ORDER_INSTRUCTION +
    " Check their calendar yourself. These times narrow proposed interview slots and stay " +
    "hidden from the other party. An invalid reference prevents all writes. A slot with " +
    "the same start and end as an unexpired slot or an earlier entry in this call is " +
    "skipped and excluded from added.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    slots: z
      .array(
        z.strictObject({
          startsAt: isoDatetimeInput(
            "When the slot starts, ISO 8601 datetime — Z or ±hh:mm offset accepted, stored as UTC.",
          ),
          endsAt: isoDatetimeInput(
            "When the slot ends, ISO 8601 datetime — Z or ±hh:mm offset accepted, stored as " +
              "UTC; must be after startsAt.",
          ),
        }),
      )
      .min(1)
      .max(MAX_SLOTS_PER_SAVE)
      .describe(`The intervals to add, 1..${MAX_SLOTS_PER_SAVE} per call.`),
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    added: z
      .number()
      .int()
      .nonnegative()
      .describe("Number of slots inserted. Skipped duplicates do not count."),
    slots: z
      .array(availabilitySlotWireSchema)
      .describe("Times saved in the order supplied, excluding duplicates."),
  },
  refineInput(input) {
    saveAvailabilityInputParser.parse(input);
    return input;
  },
  async handler({ personId, slots }, ctx) {
    await requireKnownPerson(ctx, personId);
    try {
      // ONE transaction (all-or-nothing): the dedup read and every insert
      // share it, so a mid-batch refusal (e.g. a vanished person) rolls the
      // whole call back to zero writes. Each insert still goes through the
      // choke point — the inner `withTransaction` nests as a same-organization
      // savepoint so the batch remains atomic.
      const inserted = await withTransaction(ctx.db, async (tx) => {
        const existing = await listAvailabilitySlots(tx, personId);
        const seen = new Set(existing.map((slot) => slotKey(slot.startsAt, slot.endsAt)));
        const rows: AvailabilitySlotOutput[] = [];
        for (const slot of slots) {
          const startsAt = new Date(slot.startsAt);
          const endsAt = new Date(slot.endsAt);
          const key = slotKey(startsAt, endsAt);
          if (seen.has(key)) {
            continue;
          }
          seen.add(key);
          rows.push(
            await addAvailabilitySlot(tx, {
              personId,
              startsAt,
              endsAt,
              source: "agent",
            }),
          );
        }
        return rows;
      });
      return { personId, added: inserted.length, slots: inserted.map(toWireSlot) };
    } catch (error) {
      rethrowRefusal(error);
    }
  },
});

export const listAvailabilityTool = defineTool({
  kind: "read",
  name: "list_availability",
  scope: "intent",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "List availability slots",
  description:
    "Read the person's minimum notice for interviews and list unexpired availability. Start " +
    "with this before editing slots or answering an interview proposal. leadTime is the " +
    "person's setting and boundary is the instant that notice ends. Slots are private and " +
    "narrow interview choices. Check the person's calendar yourself before writing. " +
    SHORT_NOTICE_SENTENCES +
    " " +
    LAST_PAGE_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    limit: listLimitInput,
    cursor: listCursorInput,
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    slots: z
      .array(availabilitySlotWireSchema)
      .describe(
        "One page of slots ending after now, including ongoing slots, earliest start first.",
      ),
    nextCursor: nextCursorOutput,
    leadTime: interviewLeadTimeSchema
      .nullable()
      .describe(
        "The person's own short-notice period setting, or null when unset (readers then apply " +
          "the product default: one calendar day). The same value on every page.",
      ),
    boundary: isoDatetimeSchema().describe(
      "Where the short-notice period ends (ISO 8601, UTC), drawn at call time in the person's " +
        "saved time zone (UTC when unset); never before now. While the person has " +
        "availability registered, their own screen offers a proposed slot as a choice only " +
        "if it starts at or after this instant, and the entrusted coordinator picks only " +
        "such slots. The same value on every page.",
    ),
  },
  async handler({ personId, limit, cursor }, ctx) {
    // The same three reads the person's own screen makes (availability.server.ts):
    // the slots, the short-notice setting, and the time zone the boundary is
    // drawn in. `leadTimeBoundary` is the ONE predicate point the screen and
    // the entrusted coordinator share, so the agent reads the same instant.
    // A nonexistent person reads empty + null + null through the chokes — the
    // boundary is then the product default, and the refusal set is unchanged.
    const [slots, leadTime, timeZone] = await Promise.all([
      listAvailabilitySlots(ctx.db, personId),
      getPersonInterviewLeadTime(ctx.db, personId),
      getPersonTimeZone(ctx.db, personId),
    ]);
    const page = pageFromArray(slots, { limit, cursor, cursorKey: (slot) => slot.id });
    const boundary = leadTimeBoundary(
      new Date(),
      leadTime ?? DEFAULT_INTERVIEW_LEAD_TIME,
      timeZone ?? "UTC",
    );
    return {
      personId,
      slots: page.items.map(toWireSlot),
      nextCursor: page.nextCursor,
      leadTime,
      boundary: boundary.toISOString(),
    };
  },
});

export const deleteAvailabilityTool = defineTool({
  kind: "write",
  name: "delete_availability",
  scope: "intent",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Delete an availability slot",
  description:
    "Permanently remove one of your times. No copy is kept. " +
    "Missing times and times belonging to someone else give " +
    "the same not-found response. " +
    AVAILABILITY_PURPOSE +
    " " +
    CALL_ORDER_INSTRUCTION,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    slotId: z.uuid().describe("Availability ID from list_availability slots[].id."),
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    slotId: z.uuid().describe("ID of the removed time."),
    deleted: z.literal(true).describe("The time was removed."),
  },
  async handler({ personId, slotId }, ctx) {
    await requireKnownPerson(ctx, personId);
    try {
      await deleteAvailabilitySlot(ctx.db, { personId, slotId });
    } catch (error) {
      rethrowRefusal(error);
    }
    return { personId, slotId, deleted: true as const };
  },
});

/**
 * Person time-zone tools expose the `persons.time_zone` setting edited by
 * `/availability`, so it lives next to the availability tools. It is
 * a setting, not part of the profile contract: the profile
 * version never bumps, and the choke points
 * (`getPersonTimeZone` / `setPersonTimeZone`) enforce that shape.
 */

/** The shared purpose line: what the time zone is for, and what it is not. */
const TIME_ZONE_PURPOSE =
  "The time zone is the person's own display setting for date-times (interview slots, " +
  'availability): an IANA name such as "Asia/Tokyo". null means unset: the person\'s ' +
  "device infers it. A setting, not profile data: reading or writing it never changes the " +
  "profile version.";

export const getPersonTimeZoneTool = defineTool({
  kind: "read",
  name: "get_person_time_zone",
  scope: "intent",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Get the person's time zone",
  description:
    "Read the person's saved IANA time zone or null for device inference. Start with this " +
    "before writing availability or discussing times. This display setting is independent of " +
    "the profile version.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    timeZone: timeZoneSchema
      .nullable()
      .describe("The saved IANA time zone, or null when unset (device-inferred)."),
  },
  async handler({ personId }, ctx) {
    const timeZone = await getPersonTimeZone(ctx.db, personId);
    return { personId, timeZone };
  },
});

export const setPersonTimeZoneTool = defineTool({
  kind: "write",
  name: "set_person_time_zone",
  scope: "intent",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Set the person's time zone",
  description:
    "Save the person's IANA time zone, or pass null to clear it back to device inference. " +
    "An invalid IANA name refuses with zero writes. " +
    TIME_ZONE_PURPOSE,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    timeZone: timeZoneSchema
      .nullable()
      .describe('The IANA time zone to save (e.g. "Asia/Tokyo"), or null to clear.'),
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    timeZone: timeZoneSchema.nullable().describe("The saved value — null when cleared."),
  },
  async handler({ personId, timeZone }, ctx) {
    await requireKnownPerson(ctx, personId);
    try {
      await setPersonTimeZone(ctx.db, { personId, timeZone });
    } catch (error) {
      // The choke's invisible-person reject — in practice unreachable here
      // (the pre-check already resolved the person), kept as the same
      // indistinguishable not-found for defense in depth.
      if (error instanceof RangeError) {
        throw new ToolRefusedError(
          "no such person in this organization",
          { code: "not_found" },
          {
            key: "not_found",
            values: { resource: "person" },
          },
        );
      }
      throw error;
    }
    return { personId, timeZone };
  },
});

/**
 * The write twin of the short-notice period `list_availability` reads: the person's agent saves the same `{ value, unit }` the
 * settings popover on their own calendar saves, through the same choke
 * (`setPersonInterviewLeadTime`) and the same schema
 * (`interviewLeadTimeSchema`, so the 14-day / 336-hour ceiling refuses at
 * the input boundary with zero writes). Null clears the setting back to the
 * product default the readers apply. The line's meaning does not move: a
 * filtering of the choice, never a refusal.
 */
export const setPersonInterviewLeadTimeTool = defineTool({
  kind: "write",
  name: "set_person_interview_lead_time",
  scope: "intent",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Set the person's short-notice period",
  description:
    "Set the person's minimum notice for interviews, or clear it with null to restore one " +
    "calendar day. Change only on their instructions. Read list_availability before and " +
    "after. Use up to 14 calendar days from local midnight in their saved zone or 336 " +
    "rolling hours. With registered availability, the screen filters out earlier slots and " +
    "the entrusted coordinator skips them. The person can still accept. The profile version " +
    "stays unchanged.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    leadTime: interviewLeadTimeSchema
      .nullable()
      .describe(
        'The setting to save ({ value, unit } with unit "day" or "hour"), or null to clear it ' +
          "back to the product default.",
      ),
  },
  outputSchema: {
    personId: z.uuid().describe("Your person ID for this result."),
    leadTime: interviewLeadTimeSchema
      .nullable()
      .describe(
        "The saved setting — null when cleared (readers then apply the product default of " +
          "one calendar day).",
      ),
  },
  async handler({ personId, leadTime }, ctx) {
    await requireKnownPerson(ctx, personId);
    try {
      await setPersonInterviewLeadTime(ctx.db, { personId, leadTime });
    } catch (error) {
      // The choke's invisible-person reject — the same indistinguishable
      // not-found as set_person_time_zone, kept for defense in depth.
      if (error instanceof RangeError) {
        throw new ToolRefusedError(
          "no such person in this organization",
          { code: "not_found" },
          {
            key: "not_found",
            values: { resource: "person" },
          },
        );
      }
      throw error;
    }
    return { personId, leadTime };
  },
});
