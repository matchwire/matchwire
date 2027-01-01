import {
  cancelInterviewSlot,
  CandidacyNotActiveError,
  type CandidacyRefusalReason,
  CandidacyRefusedError,
  ConfirmedSlotConflictError,
  confirmInterviewSlot,
  getCandidacyForEmployer,
  jobSeatEmployerDetail,
  getDb,
  getJobPosting,
  getPersonToken,
  InterviewNotDoneError,
  InterviewSlotContactInvalidError,
  InterviewSlotInPastError,
  InterviewSlotDeclinedError,
  InterviewSlotNotFoundError,
  InterviewStartedError,
  isInterviewStarted,
  InvalidCandidacyTransitionError,
  InvalidInterviewSlotTransitionError,
  InvalidRequisitionTransitionError,
  type JobPipelineSummary,
  listCandidaciesForJob,
  listEndedCandidaciesForJob,
  listJobPipelineSummaries,
  MatchDeclineRefusedError,
  type JobSeatEmployerCandidacyDetail,
  type EmployerCandidacyEntry,
  EmploymentConflictError,
  type EndedSelection,
  endSelection,
  DocDecisionInputError,
  type EndedCandidaciesPage,
  EvaluationRequestRefusedError,
  foldAgreedChoiceAnswers,
  interviewChoiceAnswerItems,
  latestDecisionRecordsForCandidacies,
  NoProposedSlotsError,
  transitionCandidacy,
  type TransitionCandidacyDeclineInput,
  transitionRequisition,
  recordInterviewVerdict,
  reproposeInterviewSlots,
  proposeInterviewSlot,
  readAgreementSeatAs,
  staffRecordViewer,
} from "@matchwire/db";
import type {
  CandidacyState,
  DisclosureContext,
  EndPriorEmployment,
  DocDecisionInput,
  InterviewDecisionInput,
  InterviewSlotEmployerVerdict,
  JobContact,
  RequisitionState,
} from "@matchwire/schema";
import { readClampedPage } from "./lib/page-param";
import { loadSharedContactsView, type SharedContactsView } from "./shared-contacts.server";
import { readRecordAsStaff } from "./staff-record-visibility.server";

/**
 * Server-side employer pipeline data access (ADR-0077): React Router loaders/actions call the `@matchwire/db`
 * choke points directly — the same seams the MCP tools reuse. Role restrictions belong to the surrounding route
 * gates; whose record it is belongs HERE: every write below takes the session's staff member as a required
 * argument and reads the record as that person (`readRecordAsStaff`, ADR-0149) before it writes, answering a
 * record on a job they cannot see as it answers a reference nothing holds. These wrappers and the chat's are the
 * only web sources that import the record's writers (`staff-record-writers.test.ts`), so a new face cannot write
 * without naming who is writing. The transition actor is the SESSION
 * person's own `subject_token` because the actor is the human principal. The employer verb set is enforced
 * HERE, before the seam: `withdrawn` is the candidate's verb and `converted` goes ONLY through the dedicated
 * hire-registration action below with its date input — the generic transition never passes either
 * through.
 */

/** Why a pipeline action was refused — web-tier vocabulary over the typed errors. */
export type PipelineRefusalReason =
  | CandidacyRefusalReason
  /** The move is not an employer edge of the machine (backward, terminal, withdrawal, or conversion). */
  | "invalid_transition"
  /** Hire registration found that the person already has an active tenure. */
  | "employment_conflict"
  /** The seat cannot move `from → to` (ADR-0066 requisition lifecycle). */
  | "invalid_requisition_transition"
  /** Scheduling a candidacy that already reached a terminal state. */
  | "candidacy_not_active"
  /** The stated day-of contact failed the write boundary (the choke's backstop behind the form, ADR-0217). */
  | "slot_contact_invalid"
  /** The proposal's start is at or before now (the choke's backstop behind the form's own refusal). */
  | "slot_in_past"
  /** The slot does not exist in this organization. */
  | "slot_not_found"
  /** The slot cannot move that way (confirm a non-proposed / cancel a cancelled). */
  | "invalid_slot_transition"
  /** Another slot is already confirmed for this candidacy. */
  | "confirmed_slot_conflict"
  /** The candidate declined this slot — propose another or await a changed response. */
  | "slot_declined"
  /** The confirmed slot's start has passed — nobody changes or cancels it now. */
  | "interview_started"
  /** Reproposing found no `proposed` slots — a double submit or concurrent confirmation. */
  | "no_proposed_slots"
  /** The interview has not happened (future/proposed/cancelled slot). */
  | "interview_not_done"
  /** The decline's reason record failed the choke's kind-specific requirements (boundary backstop). */
  | "decline_reason_invalid"
  | "aspect_type_mismatch"
  | "option_unknown"
  /** A required doc-lane aspect is unanswered — the decision is blocked at the choke (`missingIndices` names the blanks). */
  | "required_unanswered"
  /** The doc lane moved under the answers: an answered aspect is gone, or a required one the card never showed was added. */
  | "aspects_changed";

export type PipelineActionResult =
  | {
      ok: true;
      /** The cancel's answer: true when a CONFIRMED interview was cancelled (the terminal report), false for a proposed slot's withdrawal. */
      interview?: boolean;
    }
  | {
      refused: PipelineRefusalReason;
      /** `required_unanswered` only: the unanswered required aspects' form indices. */
      missingIndices?: readonly number[];
    };

/** The organization's per-job funnel overview (the /jobs column + the board header). */
export async function loadPipelineSummaries(
  context: DisclosureContext,
  viewerPersonId: string,
): Promise<JobPipelineSummary[]> {
  return await listJobPipelineSummaries(getDb(), context, {
    side: "staff",
    personId: viewerPersonId,
  });
}

export interface PipelineBoard {
  summary: JobPipelineSummary;
  entries: EmployerCandidacyEntry[];
}

/** The board for one job; `null` = invisible job (404 — the existing posture). */
export async function loadPipelineBoard(
  context: DisclosureContext,
  viewerPersonId: string,
  jobId: string,
): Promise<PipelineBoard | null> {
  const summaries = await loadPipelineSummaries(context, viewerPersonId);
  const summary = summaries.find((entry) => entry.jobId === jobId);
  if (summary === undefined) return null;
  const entries = await listCandidaciesForJob(
    getDb(),
    context,
    { side: "staff", personId: viewerPersonId },
    jobId,
  );
  return { summary, entries };
}

/** The selection tab's rows' two reading lines, keyed for the section component. */
export interface PipelineReadings {
  /** candidacyId → deciding note (the LATEST ledger row's non-null deciding note). */
  decisionNotes: Record<string, string>;
  /** personId → the first human answer pair (the fold's deterministic order). */
  evalAnswers: Record<string, { aspect: string; answer: string }>;
}

/**
 * Batch read for the reading lines: the decision ledger's latest deciding note per
 * candidacy and the interview evaluations' agreed choice answer per person —
 * the SAME fold the report's decline clusters aggregate, so the row is the
 * seat where agreement across all answers can be verified. Two bounded batch
 * reads, never per-row queries; visibility is the pipeline tab's existing
 * gate (`requireFullStaff` + the loader's job-visibility read).
 */
export async function loadPipelineReadings(
  context: DisclosureContext,
  input: {
    jobId: string;
    candidacyIds: readonly string[];
    personIds: readonly string[];
  },
): Promise<PipelineReadings> {
  const db = getDb();
  const [records, items] = await Promise.all([
    latestDecisionRecordsForCandidacies(db, context, input.candidacyIds),
    interviewChoiceAnswerItems(db, context, { jobId: input.jobId, personIds: input.personIds }),
  ]);
  const decisionNotes: Record<string, string> = {};
  for (const [candidacyId, record] of records) {
    if (record.decidingNote !== null) decisionNotes[candidacyId] = record.decidingNote;
  }
  const evalAnswers: Record<string, { aspect: string; answer: string }> = {};
  for (const [personId, pairs] of foldAgreedChoiceAnswers(items)) {
    const [firstPair] = pairs;
    if (firstPair !== undefined) evalAnswers[personId] = firstPair;
  }
  return { decisionNotes, evalAnswers };
}

/** The ended lens's page size — the `/candidates` browse magnitude (spec R2). */
export const ENDED_PIPELINE_PAGE_SIZE = 20;

/**
 * One page of the job's ended-candidacy history for the tab's collapsed
 * lens, at the raw `?endedPage=` value: what is no page number reads as
 * page 1 and a page past the end as the last one, so a shared URL never
 * lands on an empty lens.
 */
export async function loadEndedPipeline(
  context: DisclosureContext,
  jobId: string,
  rawPage: string | null,
): Promise<EndedCandidaciesPage & { page: number }> {
  const { result, page } = await readClampedPage(rawPage, ENDED_PIPELINE_PAGE_SIZE, (offset) =>
    listEndedCandidaciesForJob(getDb(), context, {
      jobId,
      limit: ENDED_PIPELINE_PAGE_SIZE,
      offset,
    }),
  );
  return { ...result, page };
}

/**
 * One slot row of the candidacy page: the db row plus `started` — the shared
 * INTERVIEW_STARTED predicate (`isInterviewStarted`) judged at serve
 * time, so the page drops the cancel hand on the ONE predicate the cancel
 * choke refuses by and reads no clock of its own.
 */
type PipelineCandidacySlotRow = JobSeatEmployerCandidacyDetail["slots"][number] & {
  started: boolean;
};

export interface PipelineCandidacyView {
  /** A JOB seat's detail — the page is job-keyed (`/jobs/:jobId/pipeline/:candidacyId`). */
  detail: Omit<JobSeatEmployerCandidacyDetail, "slots"> & { slots: PipelineCandidacySlotRow[] };
  /** The contact values the candidate shared with this organization; `null` = nothing to draw. */
  sharedContacts: SharedContactsView | null;
}

/**
 * One candidacy for the detail page; `null` = invisible. A record on an
 * agreed-terms seat (ADR-0229) is the same null: the page is the job's, and
 * the seat's house is the chat.
 */
export async function loadPipelineCandidacy(
  context: DisclosureContext,
  viewerPersonId: string,
  candidacyId: string,
): Promise<PipelineCandidacyView | null> {
  const read = await getCandidacyForEmployer(
    getDb(),
    context,
    { side: "staff", personId: viewerPersonId },
    candidacyId,
  );
  const detail = read === null ? null : jobSeatEmployerDetail(read);
  if (detail === null) return null;
  const sharedContacts = await loadSharedContactsView(context, detail.personId);
  return {
    detail: {
      ...detail,
      slots: detail.slots.map((slot) => ({ ...slot, started: isInterviewStarted(slot) })),
    },
    sharedContacts,
  };
}

/**
 * Move a candidacy as the session person. The employer verb set is `CANDIDACY_TRANSITIONS[state]` minus
 * `withdrawn` (the candidate's verb) and `converted` (conversion goes only through {@link
 * registerHireForEmployer} with its date input) — both refused HERE before the seam is reached. Every seam
 * refusal maps to a stable reason the UI surfaces verbatim as a form error.
 */
export async function transitionCandidacyForEmployer(
  context: DisclosureContext,
  input: {
    personId: string;
    candidacyId: string;
    to: CandidacyState;
    /** The reasoned decline (ADR-0137) — composed atomically with a `declined` transition. */
    decline?: TransitionCandidacyDeclineInput;
    /** The doc-stage recording — validated and written atomically inside the choke. */
    docDecision?: DocDecisionInput;
  },
): Promise<PipelineActionResult> {
  if (input.to === "withdrawn" || input.to === "converted") {
    return { refused: "invalid_transition" };
  }
  const db = getDb();
  const actorToken = await getPersonToken(db, input.personId);
  if (actorToken === null) {
    return { refused: "candidacy_not_found" };
  }
  if ((await readRecordAsStaff(context, input.personId, input)) === null) {
    return { refused: "candidacy_not_found" };
  }
  try {
    await transitionCandidacy(db, staffRecordViewer(context), {
      candidacyId: input.candidacyId,
      to: input.to,
      actorToken,
      ...(input.decline !== undefined && { decline: input.decline }),
      ...(input.docDecision !== undefined && { docDecision: input.docDecision }),
    });
    return { ok: true };
  } catch (error) {
    if (error instanceof InvalidCandidacyTransitionError) {
      return { refused: "invalid_transition" };
    }
    if (error instanceof DocDecisionInputError) {
      // A recording on a non-doc-decision edge is a caller bug the boundary
      // normally prevents (the docStage marker rides only the applied leg's
      // card) — collapsed like the other machine-shape refusals.
      return { refused: "invalid_transition" };
    }
    if (error instanceof CandidacyRefusedError) {
      return { refused: error.reason };
    }
    if (error instanceof MatchDeclineRefusedError) {
      // The boundary pre-validates the kind-specific requirements; the
      // choke's typed refusal is the collapsed backstop, never the messenger.
      return { refused: "decline_reason_invalid" };
    }
    if (
      error instanceof EvaluationRequestRefusedError &&
      (error.reason === "aspect_type_mismatch" ||
        error.reason === "option_unknown" ||
        error.reason === "required_unanswered" ||
        error.reason === "aspects_changed")
    ) {
      // The doc-decision recording refusals surface verbatim —
      // stable codes the decision surface maps back onto its fields.
      return {
        refused: error.reason,
        ...(error.missingIndices !== undefined && { missingIndices: error.missingIndices }),
      };
    }
    throw error;
  }
}

/**
 * Record the employer's verdict on one completed interview:
 * `passed` (the state does not move) or `declined` (the seam
 * composes the terminal transition atomically). The actor recorded on the
 * composed transition is the session person's own `subject_token`, exactly
 * as {@link transitionCandidacyForEmployer} records it.
 */
export async function recordVerdictForEmployer(
  context: DisclosureContext,
  input: {
    personId: string;
    slotId: string;
    verdict: InterviewSlotEmployerVerdict;
    /** The reasoned decline (ADR-0137), riding the composed declined transition. */
    decline?: TransitionCandidacyDeclineInput;
    /** The interview-stage recording — validated and written atomically inside the choke. */
    decision?: InterviewDecisionInput;
  },
): Promise<PipelineActionResult> {
  const db = getDb();
  const actorToken = await getPersonToken(db, input.personId);
  if (actorToken === null) {
    return { refused: "slot_not_found" };
  }
  if ((await readRecordAsStaff(context, input.personId, { slotId: input.slotId })) === null) {
    return { refused: "slot_not_found" };
  }
  try {
    await recordInterviewVerdict(db, context, {
      slotId: input.slotId,
      verdict: input.verdict,
      actorToken,
      ...(input.decline !== undefined && { decline: input.decline }),
      ...(input.decision !== undefined && { decision: input.decision }),
    });
    return { ok: true };
  } catch (error) {
    if (error instanceof InterviewSlotNotFoundError) {
      return { refused: "slot_not_found" };
    }
    if (error instanceof InterviewNotDoneError) {
      return { refused: "interview_not_done" };
    }
    if (error instanceof CandidacyNotActiveError) {
      return { refused: "candidacy_not_active" };
    }
    if (error instanceof CandidacyRefusedError) {
      return { refused: error.reason };
    }
    if (error instanceof MatchDeclineRefusedError) {
      return { refused: "decline_reason_invalid" };
    }
    throw error;
  }
}

/**
 * The company passes from the chat on agreed terms, or on a job that both
 * sides want to talk about — also before any interview was proposed, when no
 * selection record exists yet: the seam opens the record and ends it in one
 * write, with the mandatory reason (ADR-0137). The seat must exist for the
 * session's staff member (`readAgreementSeatAs`, the job's visibility,
 * ADR-0149); a seat it does not exist for answers as one nothing holds. The
 * actor recorded is that staff member.
 */
export async function endSelectionForEmployer(
  context: DisclosureContext,
  input: {
    /** The staff member who passes. */
    personId: string;
    seat: EndedSelection;
    decline: TransitionCandidacyDeclineInput;
  },
): Promise<PipelineActionResult> {
  const db = getDb();
  const { seat } = input;
  const actorToken = await getPersonToken(db, input.personId);
  const visible =
    seat.kind === "agreement"
      ? (
          await readAgreementSeatAs(db, context.organizationId, seat.agreementId, {
            personId: input.personId,
          })
        ).visible
      : (await getJobPosting(
          db,
          context,
          { side: "staff", personId: input.personId },
          seat.jobId,
        )) !== null;
  if (actorToken === null || !visible) {
    return {
      refused: seat.kind === "agreement" ? "agreement_not_available" : "job_not_available",
    };
  }
  try {
    await endSelection(
      db,
      { side: "staff", organizationId: context.organizationId },
      { seat, actorToken, decline: input.decline },
    );
    return { ok: true };
  } catch (error) {
    if (error instanceof InvalidCandidacyTransitionError) {
      return { refused: "invalid_transition" };
    }
    if (error instanceof CandidacyRefusedError) {
      return { refused: error.reason };
    }
    if (error instanceof MatchDeclineRefusedError) {
      return { refused: "decline_reason_invalid" };
    }
    // A colleague's first interview proposal can commit just before this pass.
    // The record then runs, and its end asks for the document screening's
    // required answers.
    if (error instanceof EvaluationRequestRefusedError && error.reason === "required_unanswered") {
      return { refused: error.reason };
    }
    throw error;
  }
}

/**
 * Hire registration: move an `accepted` candidacy to `converted` with the start or transfer date the
 * form provides. The ONLY web path to `converted` — the generic {@link transitionCandidacyForEmployer} keeps
 * refusing it, so conversion never happens without its date input. The seam is authoritative: it writes the
 * employment record in the same transaction; every typed refusal maps to a stable reason the UI surfaces
 * verbatim as a form error.
 */
export async function registerHireForEmployer(
  context: DisclosureContext,
  input: {
    personId: string;
    candidacyId: string;
    startDate: string;
    endPriorEmployment?: EndPriorEmployment;
  },
): Promise<PipelineActionResult> {
  const db = getDb();
  const actorToken = await getPersonToken(db, input.personId);
  if (actorToken === null) {
    return { refused: "candidacy_not_found" };
  }
  if ((await readRecordAsStaff(context, input.personId, input)) === null) {
    return { refused: "candidacy_not_found" };
  }
  try {
    const viewer = {
      side: "staff" as const,
      organizationId: context.organizationId,
      personId: input.personId,
    };
    const { startDate, endPriorEmployment } = input;
    await transitionCandidacy(db, viewer, {
      candidacyId: input.candidacyId,
      to: "converted",
      actorToken,
      employment: { startDate, ...(endPriorEmployment && { endPriorEmployment }) },
    });
    return { ok: true };
  } catch (error) {
    if (error instanceof EmploymentConflictError) {
      return { refused: "employment_conflict" };
    }
    if (error instanceof InvalidCandidacyTransitionError) {
      return { refused: "invalid_transition" };
    }
    if (error instanceof CandidacyRefusedError) {
      return { refused: error.reason };
    }
    throw error;
  }
}

/** Move the job's seat through the ADR-0066 lifecycle. */
export async function transitionRequisitionForJob(
  context: DisclosureContext,
  viewerPersonId: string,
  input: { jobId: string; to: RequisitionState; operation?: object | null },
): Promise<PipelineActionResult> {
  try {
    await transitionRequisition(
      getDb(),
      context,
      { side: "staff", personId: viewerPersonId },
      { ...input, source: "ui" },
    );
    return { ok: true };
  } catch (error) {
    if (error instanceof InvalidRequisitionTransitionError) {
      return { refused: "invalid_requisition_transition" };
    }
    if (error instanceof CandidacyRefusedError) {
      return { refused: error.reason };
    }
    throw error;
  }
}

/** Propose a slot on a candidacy; `actorPersonId` is the session person, who must be able to see the record. */
export async function proposeSlotForCandidacy(
  context: DisclosureContext,
  input: {
    candidacyId: string;
    actorPersonId: string;
    startsAt: Date;
    endsAt?: Date;
    contact?: JobContact;
  },
): Promise<PipelineActionResult> {
  const { actorPersonId, ...proposal } = input;
  if ((await readRecordAsStaff(context, actorPersonId, proposal)) === null) {
    return { refused: "candidacy_not_found" };
  }
  try {
    await proposeInterviewSlot(getDb(), context, proposal);
    return { ok: true };
  } catch (error) {
    if (error instanceof CandidacyNotActiveError) {
      return { refused: "candidacy_not_active" };
    }
    if (error instanceof InterviewSlotContactInvalidError) {
      return { refused: "slot_contact_invalid" };
    }
    if (error instanceof InterviewSlotInPastError) {
      return { refused: "slot_in_past" };
    }
    if (error instanceof CandidacyRefusedError) {
      return { refused: error.reason };
    }
    throw error;
  }
}

function slotRefusal(error: unknown): PipelineActionResult {
  if (error instanceof InterviewSlotNotFoundError) {
    return { refused: "slot_not_found" };
  }
  if (error instanceof ConfirmedSlotConflictError) {
    return { refused: "confirmed_slot_conflict" };
  }
  if (error instanceof InvalidInterviewSlotTransitionError) {
    return { refused: "invalid_slot_transition" };
  }
  if (error instanceof InterviewSlotDeclinedError) {
    // The candidate's explicit decline is a mutuality gate.
    return { refused: "slot_declined" };
  }
  if (error instanceof InterviewStartedError) {
    return { refused: "interview_started" };
  }
  throw error;
}

/**
 * Confirm a proposed slot — at most one UNDECIDED confirmed slot per candidacy (recording the previous
 * interview's result releases the next confirm, ADR-0122). `actorPersonId` is the session person: the
 * human path records who confirmed for the decision log read, while MCP confirmations keep the actor null.
 */
export async function confirmSlot(
  context: DisclosureContext,
  input: { slotId: string; actorPersonId: string },
): Promise<PipelineActionResult> {
  if ((await readRecordAsStaff(context, input.actorPersonId, input)) === null) {
    return { refused: "slot_not_found" };
  }
  try {
    await confirmInterviewSlot(getDb(), context, input);
    return { ok: true };
  } catch (error) {
    return slotRefusal(error);
  }
}

/**
 * Repropose slots as a recorded decision: the ONE web wrapper over `reproposeInterviewSlots` — the candidacy's
 * every `proposed` slot cancels in one transaction with the session person recorded as the actor (identity is
 * the session, never a form value; the web tier adds no second gate and no second writer). Typed refusals map
 * to stable reasons; the actor pre-check cannot fail for a live session person, so it deliberately stays a
 * thrown error (the `confirmSlot` posture).
 */
export async function reproposeSlots(
  context: DisclosureContext,
  input: { candidacyId: string; actorPersonId: string },
): Promise<PipelineActionResult> {
  if ((await readRecordAsStaff(context, input.actorPersonId, input)) === null) {
    return { refused: "candidacy_not_found" };
  }
  try {
    await reproposeInterviewSlots(getDb(), context, input);
    return { ok: true };
  } catch (error) {
    if (error instanceof NoProposedSlotsError) {
      return { refused: "no_proposed_slots" };
    }
    if (error instanceof CandidacyNotActiveError) {
      return { refused: "candidacy_not_active" };
    }
    if (error instanceof CandidacyRefusedError) {
      return { refused: error.reason };
    }
    throw error;
  }
}

/**
 * Cancel a proposed slot, or a confirmed one before its start (the choke
 * refuses after). `actorPersonId` = the session person, recorded as
 * who cancelled when the slot was a confirmed interview (the `confirmSlot`
 * posture — identity is the session, never a form value).
 */
export async function cancelSlot(
  context: DisclosureContext,
  input: { slotId: string; actorPersonId: string },
): Promise<PipelineActionResult> {
  if ((await readRecordAsStaff(context, input.actorPersonId, input)) === null) {
    return { refused: "slot_not_found" };
  }
  try {
    const cancelled = await cancelInterviewSlot(getDb(), context, input);
    return { ok: true, interview: cancelled.confirmedAt !== null };
  } catch (error) {
    return slotRefusal(error);
  }
}
