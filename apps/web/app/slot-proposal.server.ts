import {
  candidateSlotFit,
  getCandidacyForEmployer,
  getDb,
  getEmployerThread,
  listSlotProposalOverlap,
  type RequisitionSeat,
  staffInboxViewer,
} from "@matchwire/db";
import type {
  CandidateAvailabilityFit,
  DisclosureContext,
  SlotProposalOutput,
} from "@matchwire/schema";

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

/** The overlap for a chat's propose form; null when the chat has no candidate or no topic. */
export async function loadSlotProposalForThread(
  context: DisclosureContext,
  viewerPersonId: string,
  thread: {
    candidatePersonId: string | null;
    topic: { kind: "job"; jobId: string } | { kind: "agreement"; agreementId: string } | null;
  },
): Promise<SlotProposalOutput | null> {
  if (thread.candidatePersonId === null || thread.topic === null) return null;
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
  candidacy: { personId: string; jobId: string },
): Promise<SlotProposalOutput> {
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
  if (input.candidacyId !== undefined) {
    const detail = await getCandidacyForEmployer(
      db,
      context,
      { side: "staff", personId: viewerPersonId },
      input.candidacyId,
    );
    candidatePersonId = detail?.personId ?? null;
  } else if (input.threadId !== undefined) {
    const detail = await getEmployerThread(
      db,
      context,
      staffInboxViewer(viewerPersonId),
      input.threadId,
    );
    candidatePersonId = detail?.candidatePersonId ?? null;
  }
  if (candidatePersonId === null) return null;
  return await candidateSlotFit(db, {
    candidatePersonId,
    startsAt: input.startsAt,
    endsAt: input.endsAt,
  });
}
