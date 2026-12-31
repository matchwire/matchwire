import {
  addAvailabilitySlotsMerged,
  AvailabilitySlotDateOrderError,
  AvailabilitySlotIntervalsError,
  AvailabilitySlotRefusedError,
  deleteAvailabilitySlot,
  moveAvailabilitySlot,
  getDb,
  getPersonInterviewLeadTime,
  getPersonTimeZone,
  listAvailabilitySlots,
  listAvailabilitySlotsWithRecentPast,
  listInterviewSlotsForPerson,
  setPersonInterviewLeadTime,
  setPersonTimeZone,
} from "@matchwire/db";
import type { AvailabilitySlotOutput, InterviewLeadTime } from "@matchwire/schema";
import { ZodError } from "zod";
import { type CalendarStatus, loadCalendarStatus } from "./calendar-connections.server";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Server-side scheduling availability data access (ADR-0077): React Router loaders/actions call the
 * `@matchwire/db` availability choke points directly so future MCP tools can reuse the same seams. `personId`
 * always comes from the session, never the form. Slots are the candidate side's private filter material — no
 * staff surface ever imports this module (not disclosed, E18).
 */

/**
 * One display-only interview block on the candidate's calendar:
 * the minimal display projection plus the popover's ONE door (D-139) — the
 * room with the company, folded here from the seat's facts: the engagement
 * page on a job seat, the pair's chat on the agreed terms, null when neither
 * stands. The seat's ids themselves never reach the page.
 */
export interface AvailabilityInterviewEntry {
  id: string;
  startsAt: Date;
  endsAt: Date | null;
  status: "proposed" | "confirmed";
  roomHref: string | null;
}

/** Everything the /calendar week calendar shows. */
export interface AvailabilityOverview {
  slots: AvailabilitySlotOutput[];
  /** The saved IANA zone, or null = the display layer infers from the device. */
  timeZone: string | null;
  /** The person's minimum notice setting; null = the product default applies. */
  leadTime: InterviewLeadTime | null;
  /**
   * The person's own proposed+confirmed interview slots around the visible
   * horizon — display only, minimal projection. The window is generous
   * ([now−8d, now+92d] covers any zone's current week through the 12-week
   * horizon); the grid clips per column.
   */
  interviews: AvailabilityInterviewEntry[];
  /**
   * The toolbar's calendar status (ADR-0169) — presence only, never rows:
   * Hide the status if unconfigured. Otherwise show disconnected for no connection,
   * read live connections and show connected, and flag expired connections (D-445).
   */
  calendar: CalendarStatus;
}

export async function loadAvailabilityOverview(personId: string): Promise<AvailabilityOverview> {
  const db = getDb();
  const now = Date.now();
  const [slots, timeZone, leadTime, seats, calendar] = await Promise.all([
    // The display read carries a 7-day grace: the visible week's elapsed
    // slots stay on the canvas (movable, deletable). Matching keeps the
    // strict future-only read below.
    listAvailabilitySlotsWithRecentPast(db, personId),
    getPersonTimeZone(db, personId),
    getPersonInterviewLeadTime(db, personId),
    listInterviewSlotsForPerson(db, {
      personId,
      from: new Date(now - 8 * DAY_MS),
      to: new Date(now + 92 * DAY_MS),
    }),
    loadCalendarStatus(personId),
  ]);
  const interviews: AvailabilityInterviewEntry[] = seats.map((seat) => ({
    id: seat.id,
    startsAt: seat.startsAt,
    endsAt: seat.endsAt,
    status: seat.status,
    roomHref:
      seat.jobId !== null
        ? `/engagements/${seat.jobId}`
        : seat.threadId !== null
          ? `/conversations/${seat.threadId}`
          : null,
  }));
  return { slots, timeZone, leadTime, interviews, calendar };
}

/** The application-detail overlap inputs: slots, zone, and the ∩ boundary's lead-time setting. */
export async function loadAvailabilityForDetail(personId: string): Promise<{
  slots: AvailabilitySlotOutput[];
  timeZone: string | null;
  leadTime: InterviewLeadTime | null;
}> {
  const db = getDb();
  const [slots, timeZone, leadTime] = await Promise.all([
    listAvailabilitySlots(db, personId),
    getPersonTimeZone(db, personId),
    getPersonInterviewLeadTime(db, personId),
  ]);
  return { slots, timeZone, leadTime };
}

/**
 * The candidate viewer's saved zone is the privacy panel's
 * effective-zone source — saved ?? device, computed client-side (the staff
 * side's `getStaffTimeZone` mirrored; `null` = fall back to
 * `useDeviceTimeZone`).
 */
export async function getCandidateTimeZone(personId: string): Promise<string | null> {
  return await getPersonTimeZone(getDb(), personId);
}

/** Web-tier refusal vocabulary over the typed availability errors. */
type AvailabilityRefusalReason =
  /** endsAt <= startsAt. */
  | "invalid_interval"
  /** Invisible person/slot — one indistinguishable not-found. */
  | "not_found"
  /** Empty or oversized occurrence batch — a forged post, honest clients cannot produce it. */
  | "invalid_batch";

export type AvailabilityActionResult = { ok: true } | { refused: AvailabilityRefusalReason };

export type AddSlotsMergedActionResult =
  | { ok: true; addedCount: number }
  | { refused: AvailabilityRefusalReason };

/** The merged write: expansion happened in the action; the choke levels the union. */
export async function addSlotsMergedForPerson(input: {
  personId: string;
  intervals: { startsAt: Date; endsAt: Date }[];
}): Promise<AddSlotsMergedActionResult> {
  try {
    const result = await addAvailabilitySlotsMerged(getDb(), {
      personId: input.personId,
      intervals: input.intervals,
      source: "manual",
    });
    return { ok: true, addedCount: result.addedCount };
  } catch (error) {
    if (error instanceof AvailabilitySlotDateOrderError) return { refused: "invalid_interval" };
    if (error instanceof AvailabilitySlotIntervalsError) return { refused: "invalid_batch" };
    if (error instanceof AvailabilitySlotRefusedError) return { refused: "not_found" };
    throw error;
  }
}

/** Drag-move / edge-resize: delete + merged re-insert in the choke's one transaction. */
export async function moveSlotForPerson(input: {
  personId: string;
  slotId: string;
  startsAt: Date;
  endsAt: Date;
}): Promise<AvailabilityActionResult> {
  try {
    await moveAvailabilitySlot(getDb(), input);
    return { ok: true };
  } catch (error) {
    if (error instanceof AvailabilitySlotDateOrderError) return { refused: "invalid_interval" };
    if (error instanceof AvailabilitySlotRefusedError) return { refused: "not_found" };
    throw error;
  }
}

export async function deleteSlotForPerson(input: {
  personId: string;
  slotId: string;
}): Promise<AvailabilityActionResult> {
  try {
    await deleteAvailabilitySlot(getDb(), input);
    return { ok: true };
  } catch (error) {
    if (error instanceof AvailabilitySlotRefusedError) return { refused: "not_found" };
    throw error;
  }
}

export type SaveLeadTimeResult = { ok: true } | { refused: "invalid_lead_time" | "not_found" };

/** Save the minimum notice — schema-validated at the choke; null clears back to the default. */
export async function saveLeadTimeForPerson(input: {
  personId: string;
  leadTime: InterviewLeadTime | null;
}): Promise<SaveLeadTimeResult> {
  try {
    await setPersonInterviewLeadTime(getDb(), input);
    return { ok: true };
  } catch (error) {
    if (error instanceof ZodError) return { refused: "invalid_lead_time" };
    if (error instanceof RangeError) return { refused: "not_found" };
    throw error;
  }
}

export type SaveTimeZoneResult = { ok: true } | { refused: "invalid_time_zone" | "not_found" };

export async function saveTimeZoneForPerson(input: {
  personId: string;
  timeZone: string | null;
}): Promise<SaveTimeZoneResult> {
  try {
    await setPersonTimeZone(getDb(), input);
    return { ok: true };
  } catch (error) {
    if (error instanceof ZodError) return { refused: "invalid_time_zone" };
    if (error instanceof RangeError) return { refused: "not_found" };
    throw error;
  }
}
