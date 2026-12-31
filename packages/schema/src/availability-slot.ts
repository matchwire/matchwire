import { isoDatetimeSchema } from "./iso-datetime";
/**
 * Availability slots — the candidate's real calendar availability.
 *
 * A slot is a REAL date-time interval owned by the person, organization-wide (one list per candidate, shared across
 * every job/company). The weekday×time recurring-pattern design is deliberately excluded because it lies about
 * the real calendar. Slots are erasable, mutable person data — never capture — and their contents are NEVER
 * disclosed to the counterpart: the other side only ever sees the response to each proposed interview slot.
 */

import { z } from "zod";

/**
 * Who entered the slot: the person by hand, a connected agent, or the
 * save-time conversion of the person's own written time bands (`note`). A merged union row
 * takes the highest of `manual > note > agent`
 * among what it absorbed — a person's hand always wins, and their words win
 * over their agent.
 */
export const availabilitySlotSourceSchema = z
  .enum(["manual", "note", "agent"])
  .describe(
    "Who entered the slot: 'manual' = the person by hand, 'note' = converted from the time bands the person wrote, 'agent' = a connected agent.",
  );
export type AvailabilitySlotSource = z.infer<typeof availabilitySlotSourceSchema>;

/**
 * Zod mirror of one `availability_slots` row as the `@matchwire/db` choke
 * point returns it (Date instants — the ISO-string projection is the MCP
 * layer's job).
 */
export const availabilitySlotSchema = z
  .strictObject({
    id: z.uuid().describe("Availability ID to use when removing this time."),
    personId: z.uuid().describe("ID of the person who registered this availability."),
    startsAt: z.date().describe("When the slot starts (instant)."),
    endsAt: z.date().describe("When the slot ends (instant), always after startsAt."),
    source: availabilitySlotSourceSchema,
    createdAt: z.date().describe("When the slot row was created."),
  })
  .describe(
    "One real date-time interval the candidate is available in — organization-wide, person-owned, never disclosed to the counterpart.",
  );
export type AvailabilitySlotOutput = z.infer<typeof availabilitySlotSchema>;

/**
 * The WIRE projection of one slot: the same row with its instants
 * as ISO 8601 datetime strings — what the MCP availability tools return
 * (the Date → string projection is the MCP layer's job; the db choke point
 * keeps speaking {@link availabilitySlotSchema}'s Date instants).
 */
export const availabilitySlotWireSchema = z
  .strictObject({
    id: z.uuid().describe("Availability ID to use when removing this time."),
    personId: z.uuid().describe("ID of the person who registered this availability."),
    startsAt: isoDatetimeSchema().describe("When the slot starts (ISO 8601, UTC)."),
    endsAt: isoDatetimeSchema().describe(
      "When the slot ends (ISO 8601, UTC), always after startsAt.",
    ),
    source: availabilitySlotSourceSchema,
    createdAt: isoDatetimeSchema().describe(
      "When the person registered this time (ISO 8601, UTC).",
    ),
  })
  .describe(
    "One real date-time interval the candidate is available in — organization-wide, person-owned, never disclosed to the counterpart.",
  );
export type AvailabilitySlotWire = z.infer<typeof availabilitySlotWireSchema>;

/**
 * The ∩ predicate (spec scheduling-availability §3): does the proposed interview interval fit inside ANY of the
 * person's availability slots?
 *
 * - Closed intervals, boundaries included (a slot 19:00–21:00 covers a proposal 19:00–21:00) — same semantics as the mock's `slotCovers`.
 * - An open-ended proposal (`endsAt: null`) is treated as the point interval `[startsAt, startsAt]`: it fits
 * when its start lies inside a slot.
 * - Pure instant comparison — timezone-independent by construction.
 * - No slots ⇒ `false` for every interval (callers render the unfiltered degradation themselves — absence is degradation, not blocking).
 */
export function interviewSlotWithinAvailability(
  interval: { startsAt: Date; endsAt: Date | null },
  slots: readonly { startsAt: Date; endsAt: Date }[],
): boolean {
  const start = interval.startsAt.getTime();
  const end = interval.endsAt === null ? start : interval.endsAt.getTime();
  return slots.some((slot) => slot.startsAt.getTime() <= start && end <= slot.endsAt.getTime());
}
