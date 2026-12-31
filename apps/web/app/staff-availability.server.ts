import {
  addAvailabilitySlotsMerged,
  AvailabilitySlotDateOrderError,
  AvailabilitySlotIntervalsError,
  AvailabilitySlotRefusedError,
  type ConfirmedInterviewerSlotEntry,
  deleteAvailabilitySlot,
  getDb,
  getPersonTimeZone,
  listAvailabilitySlots,
  listAvailabilitySlotsWithRecentPast,
  listConfirmedInterviewSlotsForInterviewers,
  listOrgMembers,
  moveAvailabilitySlot,
  setPersonTimeZone,
} from "@matchwire/db";
import type { AvailabilitySlotOutput, DisclosureContext } from "@matchwire/schema";
import { ZodError } from "zod";
import { presignPersonAvatarUrls } from "./avatar.server";
import { type CalendarStatus, loadCalendarStatus } from "./calendar-connections.server";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Server-side scheduling availability data access for the company-staff realm (ADR-0077). React Router
 * loaders/actions call the `@matchwire/db` availability choke points directly. `personId` always comes from the
 * staff session, never the form (the candidate side's rule, mirrored).
 *
 * Symmetric non-disclosure boundary (E18): a staff member's slots are their own private material — candidates
 * never see them (they only ever see proposed interview slots), and the team view shows CONFIRMED INTERVIEWS
 * only, never anyone's availability. The one crossing D-139 allows: the propose forms show a staff
 * member the INTERSECTION of the candidate's registered availability and the seat's interviewers' — an
 * interviewer's availability reaches a colleague only inside that overlap, never as a list (`slot-proposal.server.ts`).
 * This module deliberately does NOT import the candidate-only
 * `availability.server.ts` (its header contract is "no staff surface ever imports this module"); the shared
 * semantics live in the ONE `@matchwire/db` choke implementation. Symmetrically, no candidate-realm surface
 * ever imports THIS module.
 */

/** One non-evaluator member row of the team view (evaluators hold no interview availability — EE10). */
export interface StaffCalendarMember {
  personId: string;
  name: string;
  /** The row's chip: a presigned display-raster URL (`presignPersonAvatarUrls`) or null — the initials chip. */
  avatarUrl: string | null;
}

/** Everything the /org/calendar page shows. */
export interface StaffCalendarOverview {
  slots: AvailabilitySlotOutput[];
  /** The saved IANA zone, or null = the display layer infers from the device. */
  timeZone: string | null;
  /**
   * The viewer's own confirmed interviews around the visible horizon
   * ([now−8d, now+92d], the candidate window mirrored) — display only.
   */
  interviews: ConfirmedInterviewerSlotEntry[];
  /** The team view: non-evaluator members × their confirmed interviews in the same window. */
  team: {
    members: StaffCalendarMember[];
    interviews: ConfirmedInterviewerSlotEntry[];
  };
  /** The toolbar's calendar status slice (ADR-0169): presence only, never rows — token-free by construction. */
  calendar: CalendarStatus;
}

export async function loadStaffCalendarOverview(
  context: DisclosureContext,
  personId: string,
): Promise<StaffCalendarOverview> {
  const db = getDb();
  const now = Date.now();
  const [slots, timeZone, allMembers, calendar] = await Promise.all([
    // The display read carries a 7-day grace: the visible week's elapsed
    // slots stay on the canvas (movable, deletable).
    listAvailabilitySlotsWithRecentPast(db, personId),
    getPersonTimeZone(db, personId),
    listOrgMembers(db, context),
    // The person-scoped calendar axis (ADR-0169 revised): the viewer's OWN
    // connections only — the team view never reads anyone's calendar.
    loadCalendarStatus(personId),
  ]);
  const roster = allMembers.filter((member) => member.role !== "evaluator");
  // One batch presign over the team rows; display rasters only, so a
  // member's client-produced original never reaches a colleague's table.
  const avatarUrls = await presignPersonAvatarUrls(roster.map((member) => member.personId));
  const members = roster.map(({ personId: memberId, name }) => ({
    personId: memberId,
    name,
    avatarUrl: avatarUrls.get(memberId) ?? null,
  }));
  // ONE choke read serves both views (the viewer is a full-staff member, so
  // their own rows are the team set filtered to themselves). The visibility
  // axis rides inside the choke (ADR-0149) — an assignee_only job's
  // interviews are already gone here for a non-assignee viewer.
  const teamInterviews = await listConfirmedInterviewSlotsForInterviewers(db, context, {
    personIds: members.map((member) => member.personId),
    from: new Date(now - 8 * DAY_MS),
    to: new Date(now + 92 * DAY_MS),
    viewer: { personId },
  });
  return {
    slots,
    timeZone,
    interviews: teamInterviews.filter((entry) => entry.personId === personId),
    team: { members, interviews: teamInterviews },
    calendar,
  };
}

/** The viewer's own slots used by the pipeline overlap annotation. */
export async function listStaffAvailabilitySlots(
  personId: string,
): Promise<AvailabilitySlotOutput[]> {
  return await listAvailabilitySlots(getDb(), personId);
}

/**
 * The staff viewer's saved zone is the pipeline/decision faces'
 * effective-zone source — saved ?? device, computed client-side. `null` =
 * no saved zone, the display layer falls back to `useDeviceTimeZone`.
 */
export async function getStaffTimeZone(personId: string): Promise<string | null> {
  return await getPersonTimeZone(getDb(), personId);
}

/** Web-tier refusal vocabulary over the typed availability errors. */
type StaffAvailabilityRefusalReason =
  /** endsAt <= startsAt. */
  | "invalid_interval"
  /** Invisible person/slot — one indistinguishable not-found. */
  | "not_found"
  /** Empty or oversized occurrence batch — a forged post, honest clients cannot produce it. */
  | "invalid_batch";

export type StaffAvailabilityActionResult =
  | { ok: true }
  | { refused: StaffAvailabilityRefusalReason };

export type StaffAddSlotsMergedActionResult =
  | { ok: true; addedCount: number }
  | { refused: StaffAvailabilityRefusalReason };

/** The merged write: expansion happened in the action; the choke levels the union. */
export async function addSlotsMergedForStaff(input: {
  personId: string;
  intervals: { startsAt: Date; endsAt: Date }[];
}): Promise<StaffAddSlotsMergedActionResult> {
  try {
    // The grid surface always writes source="manual" — the "agent" source
    // is reserved for the MCP write path.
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
export async function moveSlotForStaff(input: {
  personId: string;
  slotId: string;
  startsAt: Date;
  endsAt: Date;
}): Promise<StaffAvailabilityActionResult> {
  try {
    await moveAvailabilitySlot(getDb(), input);
    return { ok: true };
  } catch (error) {
    if (error instanceof AvailabilitySlotDateOrderError) return { refused: "invalid_interval" };
    if (error instanceof AvailabilitySlotRefusedError) return { refused: "not_found" };
    throw error;
  }
}

export async function deleteSlotForStaff(input: {
  personId: string;
  slotId: string;
}): Promise<StaffAvailabilityActionResult> {
  try {
    await deleteAvailabilitySlot(getDb(), input);
    return { ok: true };
  } catch (error) {
    if (error instanceof AvailabilitySlotRefusedError) return { refused: "not_found" };
    throw error;
  }
}

export type StaffSaveTimeZoneResult = { ok: true } | { refused: "invalid_time_zone" | "not_found" };

export async function saveTimeZoneForStaff(input: {
  personId: string;
  timeZone: string | null;
}): Promise<StaffSaveTimeZoneResult> {
  try {
    await setPersonTimeZone(getDb(), input);
    return { ok: true };
  } catch (error) {
    if (error instanceof ZodError) return { refused: "invalid_time_zone" };
    if (error instanceof RangeError) return { refused: "not_found" };
    throw error;
  }
}
