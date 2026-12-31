import type { CandidacyRow, CandidacyTransition, InterviewSlot } from "@matchwire/db";
import type {
  CandidacySnapshotOutput,
  CandidacyTransitionEvent,
  InterviewSlotSnapshotOutput,
} from "@matchwire/schema";

/**
 * Shared candidacy output mappers provide the ISO-string mirrors used by both
 * selection and pipeline tools. Database types go in and canonical schema
 * shapes come out, keeping the surfaces identical by construction.
 */

/**
 * The record's seat as the db detail reads resolve it (ADR-0229): a job, or
 * the agreed terms — exactly one is set, which the `requisitions` seat check
 * guarantees and this mirror copies without re-deciding.
 */
export interface CandidacySeat {
  jobId: string | null;
  agreementId: string | null;
}

/** ISO-string mirror of one written candidacy row + its pre-resolved seat (compile pin). */
export function toCandidacySnapshot(
  candidacy: CandidacyRow,
  seat: CandidacySeat,
): CandidacySnapshotOutput {
  return {
    candidacyId: candidacy.id,
    jobId: seat.jobId,
    agreementId: seat.agreementId,
    state: candidacy.state,
    profileVersion: candidacy.profileVersion,
    appliedAt: candidacy.appliedAt.toISOString(),
    stateChangedAt: candidacy.stateChangedAt.toISOString(),
  };
}

/** ISO-string mirror of one history row as the canonical transition-event shape. */
export function toTransitionEvent(transition: CandidacyTransition): CandidacyTransitionEvent {
  return {
    from: transition.fromState,
    to: transition.toState,
    occurredAt: transition.occurredAt.toISOString(),
    ...(transition.actorToken !== null && { actorToken: transition.actorToken }),
  };
}

/**
 * ISO-string mirror of one slot row (compile pin) — shared by the employer
 * pipeline tools and the candidate `get_selection` read, so both
 * surfaces see the same slot shape, response fields included.
 */
export function toInterviewSlotSnapshot(slot: InterviewSlot): InterviewSlotSnapshotOutput {
  // The candidacy is the slot's one parent — the selection record the
  // room's first proposal opened.
  return {
    slotId: slot.id,
    candidacyId: slot.candidacyId,
    status: slot.status,
    startsAt: slot.startsAt.toISOString(),
    endsAt: slot.endsAt?.toISOString() ?? null,
    candidateResponse: slot.candidateResponse,
    respondedAt: slot.respondedAt?.toISOString() ?? null,
    // The post-interview result pair rides every slot read — both
    // sides see the same pair shape (get_selection / pipeline reads).
    candidateVerdict: slot.candidateVerdict,
    candidateVerdictAt: slot.candidateVerdictAt?.toISOString() ?? null,
    employerVerdict: slot.employerVerdict,
    employerVerdictAt: slot.employerVerdictAt?.toISOString() ?? null,
    // The slot's own stated day-of contact (ADR-0217) — what the employer
    // wrote, never resolved against the posting here.
    contact: slot.contact,
    // The cancellation record of a cancelled confirmed interview (who and
    // when) and the candidate's own words beside a decline — null otherwise.
    cancelledAt: slot.cancelledAt?.toISOString() ?? null,
    cancelledBy: slot.cancelledBy,
    candidateAvailabilityNote: slot.candidateAvailabilityNote,
  };
}
