import {
  type CandidateAvailabilityFit,
  candidateAvailabilityFit,
  DEFAULT_INTERVIEW_LEAD_TIME,
  type DisclosureContext,
  type Interval,
  intersectIntervals,
  leadTimeBoundary,
  SLOT_PROPOSAL_WINDOW_DAYS,
  type SlotProposalBasis,
  unionIntervals,
} from "@matchwire/schema";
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
 * `candidateSlotFit` is the per-interval word beside a hand-typed slot —
 * "within", "outside", or "unknown" while nothing is registered (absence is
 * never read as "outside"). Asked interval by interval, it is an oracle over
 * the same list; D-139 places that word on the company's side as the
 * residue of the disclosure line, and this header records it.
 */

export interface SlotProposalOverlap {
  basis: SlotProposalBasis;
  /** The interviewers' display names when they are the basis; empty otherwise. */
  basisNames: string[];
  overlap: Interval[];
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
  const interviewers = await seatStaffAddressees(
    db,
    context.organizationId,
    input.seat,
    "interviewer",
  );
  const basis: SlotProposalBasis =
    interviewers.length > 0 ? "interviewer" : input.viewerPersonId !== null ? "viewer" : null;
  const people =
    basis === "interviewer"
      ? interviewers.map((person) => person.personId)
      : basis === "viewer" && input.viewerPersonId !== null
        ? [input.viewerPersonId]
        : [];
  const companySlots = unionIntervals(
    (await Promise.all(people.map((personId) => listAvailabilitySlots(db, personId)))).flat(),
  );
  // Nobody on the company side has availability: the candidate's list is
  // never shown bare, so there is no overlap to offer.
  if (companySlots.length === 0) return { basis: null, basisNames: [], overlap: [] };
  const now = input.now ?? new Date();
  const from = await candidateBoundary(db, input.candidatePersonId, now);
  const to = new Date(from.getTime() + SLOT_PROPOSAL_WINDOW_DAYS * DAY_MS);
  const candidateSlots = await listAvailabilitySlots(db, input.candidatePersonId);
  return {
    basis,
    basisNames: basis === "interviewer" ? interviewers.map((person) => person.name) : [],
    overlap: intersectIntervals(candidateSlots, companySlots, { from, to }),
  };
}

/** The per-slot word for one interval the company typed — see the module header. */
export async function candidateSlotFit(
  db: AnyDb,
  input: { candidatePersonId: string; startsAt: Date; endsAt: Date | null },
): Promise<CandidateAvailabilityFit> {
  const candidateSlots = await listAvailabilitySlots(db, input.candidatePersonId);
  return candidateAvailabilityFit(input, candidateSlots);
}
