import {
  type CandidateAvailabilityFit,
  candidateAvailabilityFit,
  DEFAULT_INTERVIEW_LEAD_TIME,
  type DisclosureContext,
  type Interval,
  SLOT_PROPOSAL_MAX,
  leadTimeBoundary,
  SLOT_PROPOSAL_WINDOW_DAYS,
  type SlotProposalBasis,
  unionIntervals,
} from "@matchwire/schema";
import { and, eq } from "drizzle-orm";
import type { EmployerThreadDetail } from "./employer-inbox";
import { agreements, requisitions } from "./schema";
import { confirmedTimes, freeMinutes } from "./interview-busy-times";
import { listAvailabilitySlots } from "./availability-slots";
import type { RequisitionSeat } from "./candidacies";
import { getPersonInterviewLeadTime, getPersonTimeZone } from "./candidate-profile";
import { seatStaffAddressees } from "./seat-staff";
import type { AnyDb } from "./transaction";

/**
 * The company's slot-proposal read (product canon §3 7; D-139): the times
 * where the candidate's registered availability and the interviewer's own
 * overlap, offered first in the two proposal forms and the two agent reads.
 *
 * The disclosure line, stated once: this module returns the INTERSECTION only.
 * No row id, no source, no interval outside the intersection, and nothing at
 * all of the candidate's list when the company side has no availability to
 * bound it with (`basis: null`, empty overlap) — a company only ever learns a
 * time it could already see on its own interviewer's calendar (E18). The
 * candidate is named by a person id the CALLER resolved from an
 * organization-scoped record (a candidacy, a chat), never from input; the
 * seat decides whose availability bounds the overlap: the seat's
 * interviewers (`seatStaffAddressees`, ADR-0229), else the viewing staff
 * member's own (the same line the pipeline's fit chip draws), and the
 * interviewers' names travel only when they are the basis. The window is
 * the candidate's lead-time boundary plus {@link SLOT_PROPOSAL_WINDOW_DAYS}:
 * nothing the candidate's own screen folds away is offered.
 *
 * MCP proposals report the fit against registered candidate hours. For a
 * typed time the web form also passes the authorized seat. It gets the
 * same "outside" for a busy time, without learning whose schedule blocked it.
 */

export interface SlotProposalOverlap {
  basis: SlotProposalBasis;
  /** The interviewers' display names when they are the basis; empty otherwise. */
  basisNames: string[];
  overlap: Interval[];
}

/** A current topic may start a selection even before a requisition exists. */
export async function canProposeFromThread(
  db: AnyDb,
  { organizationId }: DisclosureContext,
  thread: Pick<
    EmployerThreadDetail,
    | "closedAt"
    | "candidatePersonId"
    | "topic"
    | "pairMutual"
    | "awaitsRenewedInterest"
    | "candidacy"
  >,
): Promise<boolean> {
  const { topic, candidatePersonId } = thread;
  if (thread.closedAt !== null || !topic || !candidatePersonId) return false;
  if (topic.kind === "job") {
    if (!thread.pairMutual || thread.awaitsRenewedInterest) return false;
  } else {
    if (thread.candidacy?.state === "withdrawn") return false;
    const [answered] = await db
      .select({ id: agreements.id })
      .from(agreements)
      .where(
        and(
          eq(agreements.organizationId, organizationId),
          eq(agreements.personId, candidatePersonId),
          eq(agreements.id, topic.agreementId),
          eq(agreements.answer, "proceed"),
        ),
      );
    if (!answered) return false;
  }
  const [seat] = await db
    .select({ state: requisitions.state })
    .from(requisitions)
    .where(
      and(
        eq(requisitions.organizationId, organizationId),
        topic.kind === "job"
          ? eq(requisitions.jobId, topic.jobId)
          : eq(requisitions.agreementId, topic.agreementId),
      ),
    );
  return !seat || seat.state === "open";
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The candidate's own window start — the lead time drawn in their stored zone (UTC when unset). */
async function candidateBoundary(db: AnyDb, personId: string, now: Date): Promise<Date> {
  const [lead, timeZone] = await Promise.all([
    getPersonInterviewLeadTime(db, personId),
    getPersonTimeZone(db, personId),
  ]);
  return leadTimeBoundary(now, lead ?? DEFAULT_INTERVIEW_LEAD_TIME, timeZone ?? "UTC");
}

// Intersect sorted, disjoint intervals without dropping later times before
// we have accounted for every participant and every confirmed interview.
function commonHours(left: Interval[], right: Interval[]): Interval[] {
  const common: Interval[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const a = left[i];
    const b = right[j];
    if (!a || !b) break;
    const startsAt = a.startsAt > b.startsAt ? a.startsAt : b.startsAt;
    const endsAt = a.endsAt < b.endsAt ? a.endsAt : b.endsAt;
    if (startsAt < endsAt) common.push({ startsAt, endsAt });
    if (a.endsAt <= b.endsAt) i++;
    if (b.endsAt <= a.endsAt) j++;
  }
  return common;
}

async function proposalParticipants(
  db: AnyDb,
  organizationId: string,
  seat: RequisitionSeat,
  viewerPersonId: string | null,
) {
  const interviewers = await seatStaffAddressees(db, organizationId, seat, "interviewer");
  const people = interviewers.length
    ? interviewers.map((person) => person.personId)
    : viewerPersonId
      ? [viewerPersonId]
      : [];
  // A recorder on agreed terms also attends, but does not supply registered
  // hours unless they are an interviewer or the fallback viewer.
  const owners =
    seat.kind === "agreement" ? await seatStaffAddressees(db, organizationId, seat, "owner") : [];
  const personIds = [...people, ...owners.map((owner) => owner.personId)];
  return { interviewers, people, staff: { organizationId, personIds } };
}

async function sharedHours(
  db: AnyDb,
  candidatePersonId: string,
  people: string[],
  now: Date,
  candidateSlots?: Interval[],
) {
  const calendars = await Promise.all(
    people.map((personId) => listAvailabilitySlots(db, personId)),
  );
  if (!people.length || calendars.some((slots) => slots.length === 0)) return null;
  const from = await candidateBoundary(db, candidatePersonId, now);
  const window = {
    startsAt: new Date(Math.max(now.getTime() + 1, from.getTime())),
    endsAt: new Date(from.getTime() + SLOT_PROPOSAL_WINDOW_DAYS * DAY_MS),
  };
  let common = [window];
  const candidate = candidateSlots ?? (await listAvailabilitySlots(db, candidatePersonId));
  for (const slots of [candidate, ...calendars]) {
    common = commonHours(common, unionIntervals(slots));
    if (!common.length) break;
  }
  return { common, window };
}

export async function listSlotProposalOverlap(
  db: AnyDb,
  context: DisclosureContext,
  input: {
    candidatePersonId: string;
    seat: RequisitionSeat;
    /** The viewing staff member; null for a credential that is no person (the agent's service key). */
    viewerPersonId: string | null;
    now?: Date;
  },
): Promise<SlotProposalOverlap> {
  const { interviewers, people, staff } = await proposalParticipants(
    db,
    context.organizationId,
    input.seat,
    input.viewerPersonId,
  );
  const hours = await sharedHours(db, input.candidatePersonId, people, input.now ?? new Date());
  if (!hours) return { basis: null, basisNames: [], overlap: [] };
  const { common, window } = hours;
  const busy = common.length
    ? await confirmedTimes(db, input.candidatePersonId, window, staff)
    : [];
  return {
    basis: interviewers.length ? "interviewer" : "viewer",
    basisNames: interviewers.map((person) => person.name),
    overlap: freeMinutes(common, busy).slice(0, SLOT_PROPOSAL_MAX),
  };
}

/** The per-slot word for one interval the company typed — see the module header. */
export async function candidateSlotFit(
  db: AnyDb,
  input: { candidatePersonId: string; startsAt: Date; endsAt: Date | null },
  form?: { organizationId: string; seat: RequisitionSeat; viewerPersonId: string },
): Promise<CandidateAvailabilityFit> {
  const now = new Date();
  if (form && input.startsAt <= now) return "unknown";
  const candidateSlots = await listAvailabilitySlots(db, input.candidatePersonId);
  const fit = candidateAvailabilityFit(input, candidateSlots);
  if (!form || fit !== "within") return fit;
  const { organizationId, seat, viewerPersonId } = form;
  const { people, staff } = await proposalParticipants(db, organizationId, seat, viewerPersonId);
  const hours = await sharedHours(db, input.candidatePersonId, people, now, candidateSlots);
  // Test the whole input against the uncapped overlap, including a start with no end.
  if (
    !hours?.common.some(
      ({ startsAt, endsAt }) =>
        startsAt <= input.startsAt &&
        input.startsAt < endsAt &&
        (input.endsAt === null || input.endsAt <= endsAt),
    )
  )
    return fit;
  const busy = await confirmedTimes(db, input.candidatePersonId, input, staff);
  return busy.length ? "outside" : fit;
}
