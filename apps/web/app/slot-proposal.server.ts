import {
  candidateSlotFit,
  canProposeFromThread,
  getCandidacyForEmployer,
  getDb,
  getEmployerThread,
  listSlotProposalOverlap,
  type RequisitionSeat,
  seatOf,
  staffInboxViewer,
} from "@matchwire/db";
import type {
  CandidacyState,
  CandidateAvailabilityFit,
  DisclosureContext,
  SlotProposalOutput,
} from "@matchwire/schema";

import type { InboxThreadDetail } from "./messages.server";
import { isActiveCandidacyState } from "./components/candidacy-labels";

/**
 * Server-side reads behind the company's two slot-proposal forms (D-139): the overlap of the
 * candidate's registered availability and the
 * interviewer side's, offered first, and the per-slot word beside a typed
 * slot. The candidate is always resolved from an organization-scoped record
 * the session staff member may read — a candidacy or a chat — never from a
 * person id in the request, and the db read behind both holds the
 * disclosure line: the intersection only, the word only, never the list.
 */

/** The seat a chat's topic names (ADR-0229). */
function topicSeat(
  topic: { kind: "job"; jobId: string } | { kind: "agreement"; agreementId: string },
): RequisitionSeat {
  return topic.kind === "job"
    ? { kind: "job", jobId: topic.jobId }
    : { kind: "agreement", agreementId: topic.agreementId };
}

function toWire(overlap: Awaited<ReturnType<typeof listSlotProposalOverlap>>): SlotProposalOutput {
  return {
    basis: overlap.basis,
    basisNames: overlap.basisNames,
    overlap: overlap.overlap.map((interval) => ({
      startsAt: interval.startsAt.toISOString(),
      endsAt: interval.endsAt.toISOString(),
    })),
  };
}

/** The overlap for an open chat on a topic that can take a proposal. */
export async function loadSlotProposalForThread(
  context: DisclosureContext,
  viewerPersonId: string,
  thread: InboxThreadDetail,
): Promise<SlotProposalOutput | null> {
  if (
    thread.candidatePersonId === null ||
    thread.topic === null ||
    !(await canProposeFromThread(getDb(), context, thread))
  )
    return null;
  return toWire(
    await listSlotProposalOverlap(getDb(), context, {
      candidatePersonId: thread.candidatePersonId,
      seat: topicSeat(thread.topic),
      viewerPersonId,
    }),
  );
}

/** The overlap for a job-seat candidacy's propose form. */
export async function loadSlotProposalForCandidacy(
  context: DisclosureContext,
  viewerPersonId: string,
  candidacy: { personId: string; jobId: string; state: CandidacyState },
): Promise<SlotProposalOutput> {
  if (!isActiveCandidacyState(candidacy.state)) return { basis: null, basisNames: [], overlap: [] };
  return toWire(
    await listSlotProposalOverlap(getDb(), context, {
      candidatePersonId: candidacy.personId,
      seat: { kind: "job", jobId: candidacy.jobId },
      viewerPersonId,
    }),
  );
}

/**
 * The per-slot word for one typed interval, the candidate resolved through
 * the record the form belongs to. `null` = the record is not one the
 * session staff member may read (one indistinguishable answer).
 */
export async function loadSlotFit(
  context: DisclosureContext,
  viewerPersonId: string,
  input: { candidacyId?: string; threadId?: string; startsAt: Date; endsAt: Date | null },
): Promise<CandidateAvailabilityFit | null> {
  const db = getDb();
  let candidatePersonId: string | null = null;
  let seat: RequisitionSeat | null = null;
  if (input.candidacyId !== undefined) {
    const detail = await getCandidacyForEmployer(
      db,
      context,
      { side: "staff", personId: viewerPersonId },
      input.candidacyId,
    );
    if (!detail || !isActiveCandidacyState(detail.state)) return null;
    candidatePersonId = detail.personId;
    seat = seatOf(detail);
  } else if (input.threadId !== undefined) {
    const detail = await getEmployerThread(
      db,
      context,
      staffInboxViewer(viewerPersonId),
      input.threadId,
    );
    if (!detail || !(await canProposeFromThread(db, context, detail))) return null;
    candidatePersonId = detail.candidatePersonId;
    if (detail.topic) seat = topicSeat(detail.topic);
  }
  if (candidatePersonId === null || seat === null) return null;
  return await candidateSlotFit(
    db,
    {
      candidatePersonId,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
    },
    { ...context, seat, viewerPersonId },
  );
}
