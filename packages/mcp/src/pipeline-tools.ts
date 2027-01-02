import { staffLabels } from "./screen-labels";
import {
  cancelInterviewSlot,
  CandidacyNotActiveError,
  candidateSlotFit,
  CandidacyRefusedError,
  ConfirmedSlotConflictError,
  confirmInterviewSlot,
  type DEFAULT_INTERVIEW_DURATION_MINUTES,
  type EmployerCandidacyDetail,
  type EmployerCandidacyEntry,
  EmploymentConflictError,
  type EmploymentRow,
  type EndedSelection,
  endSelection,
  EvaluationRequestRefusedError,
  getCandidacyForEmployer,
  getInterviewSlotParent,
  getJobPosting,
  InterviewNotDoneError,
  type InterviewSlot,
  InterviewSlotContactInvalidError,
  InterviewSlotDateOrderError,
  InterviewSlotDeclinedError,
  InterviewSlotInPastError,
  InterviewSlotNotFoundError,
  InterviewStartedError,
  InvalidCandidacyTransitionError,
  InvalidInterviewSlotTransitionError,
  InvalidRequisitionTransitionError,
  type JobPipelineSummary,
  listCandidaciesForJob,
  listJobPipelineSummaries,
  listSlotProposalOverlap,
  proposeInterviewSlot,
  readAgreementSeatAs,
  recordInterviewVerdict,
  type Requisition,
  seatOf,
  staffRecordViewer,
  transitionCandidacy,
  type TransitionCandidacyResult,
  transitionRequisition,
} from "@matchwire/db";
import { employerViewer } from "./employer-viewer";
import { requireVisibleJobPosting, staffJobViewer } from "./job-posting-tools";
import {
  type CandidacyState,
  cancelledInterviewOf,
  candidacySnapshotSchema,
  candidacyTransitionEventSchema,
  candidateAvailabilityFitSchema,
  type EmploymentSnapshotOutput,
  employmentSnapshotSchema,
  employmentTypeSchema,
  endPriorEmploymentSchema,
  validHireDates,
  interviewSlotEmployerVerdictSchema,
  interviewSlotContactWriteSchema,
  interviewSlotSnapshotSchema,
  type JobPipelineSummaryOutput,
  jobPipelineSummarySchema,
  type PipelineCandidacyDetailOutput,
  type PipelineCandidacyEntryOutput,
  pipelineCandidacyDetailSchema,
  pipelineCandidacyEntrySchema,
  type RequisitionSnapshotOutput,
  requisitionSnapshotSchema,
  requisitionStateSchema,
  STRING_SHORT_MAX_LENGTH,
  TERMINAL_CANDIDACY_STATES,
} from "@matchwire/schema";
import { z } from "zod";
import { toCandidacySnapshot, toInterviewSlotSnapshot, toTransitionEvent } from "./candidacy-view";
import { toSlotProposal } from "./slot-proposal-view";
import { isoDatetimeInput } from "./datetime";
import { AGREED_TERMS_SEAT_CLAUSE, EMPLOYER_PUBLISHED_JOB_SENTENCE } from "./guidance";
import { loadPairMaterialState } from "./material-request-tools";
import {
  listCursorInput,
  listLimitInput,
  nextCursorOutput,
  LAST_PAGE_SENTENCE,
  pageFromArray,
} from "./pagination";
import { defineTool, NO_SUBJECT, type ToolContext, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * Selection-pipeline MCP tools mirror the employer pipeline board over the same `@matchwire/db` choke points:
 * the employer read models (`listJobPipelineSummaries` / `listCandidaciesForJob` / `getCandidacyForEmployer`),
 * the single candidacy writer (`transitionCandidacy`), the slot writers
 * (`propose/confirm/cancelInterviewSlot`), and `transitionRequisition`. Nothing here re-implements a machine, a
 * capture mapping, or a gate; this layer maps typed refusals to stable, verbatim messages.
 *
 * - **Every write passes only while the job is published** (`publishedJob`): the posting being live is the hiring team's permission covering pipeline operation (stage moves, slot operations, seat control) alike. A record on the agreed terms (ADR-0229) names no job, so the gate has nothing to check and the write passes — the seat's own permission is the agreement the person answered.
 * - **The job resolves organization-scoped before that check**: nonexistent, cross-organization, and garbage ids refuse identically with no existence oracle.
 * - **The candidacy contracts carry the seat as the db reads resolve it**: `jobId` or `agreementId`, exactly one; the job-keyed verbs (`transition_requisition`, `list_pipeline_candidacies`) take a job input and never meet the other seat.
 * - **`withdrawn` / `converted` are structurally unreachable from the generic mover**: the input enum carries only the employer edges (forward + declined) — withdrawal is the candidate's verb, while conversion has its own deliberate tool.
 * - **The actor is the credential's subject_token** (`viewer.viewerToken`): the agent is the acting principal on this surface, exactly as the web board records the human seat. Operational reads log no impressions.
 */

/** The db's constant as a type: a change there fails the typecheck here, and the unit tests' db mocks need no value. */
const INTERVIEW_MINUTES_WITHOUT_END: typeof DEFAULT_INTERVIEW_DURATION_MINUTES = 60;

/** When a confirmed interview counts as held: `isInterviewDone` in `@matchwire/db`. */
export const ENDED_INTERVIEW_SLOT_CLAUSE =
  "the interview was confirmed and has ended (at its end time, or " +
  `${INTERVIEW_MINUTES_WITHOUT_END} minutes after its start if none is set)`;

/** Stable refusal for a candidacy the caller cannot see — identical for nonexistent, cross-organization, and garbage ids. */
const NO_SUCH_CANDIDACY_MESSAGE = "no such selection in this organization";

/** Stable refusal for a `(candidacyId, slotId)` pair the caller cannot see — identical for a missing candidacy, a missing slot, and a slot of another candidacy. */
const NO_SUCH_SLOT_MESSAGE = "no such selection or interview slot in this organization";

/**
 * Employer transition targets include the forward edges plus decline.
 * `withdrawn` (the candidate's verb) and `converted` (`convert_candidacy`'s
 * own verb) are deliberately absent — a Zod input reject, never
 * resolved, nothing filed. `satisfies` pins every literal to the canonical
 * vocabulary.
 */
const EMPLOYER_TRANSITION_TARGETS = [
  "screening_passed",
  "interviewing",
  "offered",
  "accepted",
  "declined",
] as const satisfies readonly CandidacyState[];

/** ISO-string mirror of one funnel summary (compile pin: db type in, schema type out). */
function toJobPipelineSummary(summary: JobPipelineSummary): JobPipelineSummaryOutput {
  return {
    jobId: summary.jobId,
    title: summary.title,
    published: summary.published,
    requisitionState: summary.requisitionState,
    counts: summary.counts,
  };
}

/** ISO-string mirror of one board entry (compile pin). */
function toPipelineCandidacyEntry(entry: EmployerCandidacyEntry): PipelineCandidacyEntryOutput {
  return {
    candidacyId: entry.candidacyId,
    personId: entry.personId,
    personName: entry.personName,
    state: entry.state,
    profileVersion: entry.profileVersion,
    endedBeforeStart: entry.openedOnlyToBeEnded,
    appliedAt: entry.appliedAt.toISOString(),
    stateChangedAt: entry.stateChangedAt.toISOString(),
    confirmedSlotStartsAt: entry.confirmedSlotStartsAt?.toISOString() ?? null,
  };
}

/**
 * ISO-date mirror of the employment row created by conversion. Only tenure
 * facts surface; `state` and `source` are constants of
 * the conversion path and ids stay server-side.
 */
function toEmploymentSnapshot(employment: EmploymentRow): EmploymentSnapshotOutput {
  return {
    startDate: employment.startDate,
    ...(employment.title !== null && { title: employment.title }),
    ...(employment.employmentType !== null && { employmentType: employment.employmentType }),
  };
}

/**
 * The detail mirror picks its fields EXPLICITLY: the db detail carries the
 * applicant's `personToken` (a server-side identity, consumed by the seams)
 * and it must never ride into a tool output. The seat is copied as read —
 * a job, or the agreed terms with the pair's chat.
 */
function toPipelineCandidacyDetail(detail: EmployerCandidacyDetail): PipelineCandidacyDetailOutput {
  return {
    ...toPipelineCandidacyEntry(detail),
    ...(detail.priorEmployment && { priorEmployment: detail.priorEmployment }),
    jobId: detail.jobId,
    jobTitle: detail.jobTitle,
    jobPublished: detail.jobPublished,
    agreementId: detail.agreementId,
    threadId: detail.threadId,
    requisitionState: detail.requisitionState,
    transitions: detail.transitions.map(toTransitionEvent),
    slots: detail.slots.map(toInterviewSlotSnapshot),
  };
}

/** Seat-state mirror of one requisitions row (compile pin) — the lifecycle verb is job-keyed, so the seat is a job's. */
function toRequisitionSnapshot(requisition: Requisition): RequisitionSnapshotOutput {
  if (requisition.jobId === null) {
    throw new Error("transitionRequisition returned an agreement seat");
  }
  return { jobId: requisition.jobId, state: requisition.state };
}

/**
 * Resolve one candidacy organization-scoped, or refuse with ONE stable message —
 * nonexistent, cross-organization, and garbage ids are indistinguishable (the read
 * model's own posture). Used by the detail read, and by every candidacy
 * write's ref BEFORE the published-job check.
 * The detail comes back on whichever seat the record sits — a job, or the
 * agreed terms (ADR-0229) — exactly as the db read resolves it.
 */
async function resolveCandidacy(
  ctx: ToolContext,
  candidacyId: string,
  message: string,
  resource: "candidacy" | "candidacy_or_slot" = "candidacy",
): Promise<EmployerCandidacyDetail> {
  const detail = await getCandidacyForEmployer(
    ctx.db,
    employerViewer(ctx.viewer),
    staffJobViewer(ctx),
    candidacyId,
  );
  if (detail === null)
    throw new ToolRefusedError(
      message,
      { code: "not_found" },
      {
        key: "not_found",
        values: { resource },
      },
    );
  return detail;
}

/**
 * The pipeline writes' job: the candidacy's real job, which the published-job
 * check then requires to be live — `null` on the agreed terms, which names no
 * job and so passes the gate.
 */
async function candidacyJobOf(ctx: ToolContext, candidacyId: string): Promise<string | null> {
  const detail = await resolveCandidacy(ctx, candidacyId, NO_SUCH_CANDIDACY_MESSAGE);
  return detail.jobId;
}

/**
 * The slot writes' job. With `candidacyId`, it resolves the candidacy and
 * requires the slot to be one of ITS slots — the check anchors to the slot's
 * real job with existing reads only. With `candidacyId` OMITTED, the slot
 * resolves through its own parent (`getInterviewSlotParent` — the candidacy
 * the conversation room's first proposal opened), and the job is the
 * parent's. Either arm answers `null` on an agreed-terms seat (ADR-0229),
 * which names no job and so passes the published-job gate: slot operation
 * is job-process work either way (the same tool never changes its rule by
 * how the caller named the slot). A missing candidacy, a missing slot, and a
 * mismatched pair are ONE identical stable refusal.
 */
async function slotJobOf(
  ctx: ToolContext,
  input: { candidacyId?: string; slotId: string },
): Promise<string | null> {
  let candidacyId = input.candidacyId;
  if (candidacyId === undefined) {
    const parent = await getInterviewSlotParent(
      ctx.db,
      staffRecordViewer(employerViewer(ctx.viewer)),
      input.slotId,
    );
    if (parent === null) {
      throw new ToolRefusedError(
        NO_SUCH_SLOT_MESSAGE,
        { code: "not_found" },
        { key: "not_found", values: { resource: "candidacy_or_slot" } },
      );
    }
    candidacyId = parent.candidacyId;
  }
  // Both arms read the record through the one staff-visible candidacy read:
  // how the caller named the slot never changes who may operate it.
  const detail = await resolveCandidacy(
    ctx,
    candidacyId,
    NO_SUCH_SLOT_MESSAGE,
    "candidacy_or_slot",
  );
  if (!detail.slots.some((slot) => slot.id === input.slotId)) {
    throw new ToolRefusedError(
      NO_SUCH_SLOT_MESSAGE,
      { code: "not_found" },
      {
        key: "not_found",
        values: { resource: "candidacy_or_slot" },
      },
    );
  }
  return detail.jobId;
}

/** Surface the slot writers' stable, non-leaky typed refusals verbatim. */
function refuseSlotErrors(error: unknown): never {
  if (
    error instanceof InterviewSlotNotFoundError ||
    error instanceof InvalidInterviewSlotTransitionError ||
    error instanceof ConfirmedSlotConflictError ||
    error instanceof InterviewSlotDeclinedError ||
    error instanceof InterviewStartedError
  ) {
    throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
  }
  throw error;
}

export const listJobPipelinesTool = defineTool({
  kind: "read",
  name: "list_job_pipelines",
  screenLabels: staffLabels,
  scope: "pipeline",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "List the organization's job pipelines",
  description:
    "List company jobs visible to this connection and selection counts by stage, newest jobs first. " +
    "Start with this for hiring progress. Drafts count. Assignee-only jobs are visible to " +
    "active assignees or, if there are none, to admins. Unbound keys never see them. " +
    "A missing requisition means open. " +
    LAST_PAGE_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    limit: listLimitInput,
    cursor: listCursorInput,
  },
  outputSchema: {
    pipelines: z
      .array(jobPipelineSummarySchema)
      .describe("One page of visible jobs with selection counts, newest job first."),
    nextCursor: nextCursorOutput,
  },
  async handler({ limit, cursor }, ctx) {
    const summaries = await listJobPipelineSummaries(
      ctx.db,
      employerViewer(ctx.viewer),
      staffJobViewer(ctx),
    );
    const page = pageFromArray(summaries, { limit, cursor, cursorKey: (summary) => summary.jobId });
    return { pipelines: page.items.map(toJobPipelineSummary), nextCursor: page.nextCursor };
  },
});

export const listPipelineCandidaciesTool = defineTool({
  kind: "read",
  name: "list_pipeline_candidacies",
  scope: "pipeline",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "List selection records for a job",
  description:
    "List candidates by latest change for a job, with name, state, profile version and confirmed interview time. " +
    "Hidden or missing jobs return no entries. " +
    "If endedBeforeStart, report only that it ended before a slot proposal. " +
    LAST_PAGE_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    limit: listLimitInput,
    cursor: listCursorInput,
  },
  outputSchema: {
    candidacies: z
      .array(pipelineCandidacyEntrySchema)
      .describe("Selection records for this job, most recent stage change first."),
    nextCursor: nextCursorOutput,
  },
  async handler({ jobId, limit, cursor }, ctx) {
    const entries = await listCandidaciesForJob(
      ctx.db,
      employerViewer(ctx.viewer),
      staffJobViewer(ctx),
      jobId,
    );
    const page = pageFromArray(entries, {
      limit,
      cursor,
      cursorKey: (entry) => entry.candidacyId,
    });
    return { candidacies: page.items.map(toPipelineCandidacyEntry), nextCursor: page.nextCursor };
  },
});

export const getPipelineCandidacyTool = defineTool({
  kind: "read",
  name: "get_pipeline_candidacy",
  scope: "pipeline",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Read a candidate's selection details",
  description:
    "Read progress, interviews and disclosures for a job or agreed terms. " +
    "For accepted selections, priorEmployment identifies active employment from another visible selection. " +
    "Use threadId with get_employer_thread. " +
    "Check materialRequests including declines before request_material on a job. " +
    "disclosedMaterials and sharedContacts show access. " +
    "slotProposal favors overlap and hides candidate availability. " +
    "Use propose_interview_slot for future starts and check fit. " +
    "cancelledInterview means no slot remains. " +
    "Propose again or decline with transition_candidacy. " +
    "Missing and other companies' IDs fail alike. " +
    "If endedBeforeStart, report only that it ended before a slot proposal.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    candidacyId: z
      .uuid()
      .describe("Selection ID from list_pipeline_candidacies candidacies[].candidacyId."),
  },
  outputSchema: {
    candidacy: pipelineCandidacyDetailSchema,
  },
  async handler({ candidacyId }, ctx) {
    const detail = await resolveCandidacy(ctx, candidacyId, NO_SUCH_CANDIDACY_MESSAGE);
    // The pair's material state — additive optional fields; the
    // candidacy IS the relationship container on either seat (ADR-0229), so
    // the history is present here, empty or not.
    const terminal = (TERMINAL_CANDIDACY_STATES as readonly string[]).includes(detail.state);
    const [materialState, slotProposal] = await Promise.all([
      loadPairMaterialState(ctx, { seat: seatOf(detail), personId: detail.personId }),
      // The slot-proposal overlap: the seat's interviewers'
      // availability, else the credential's person's own — never the
      // candidate's list.
      terminal || (detail.jobId !== null && !detail.jobPublished)
        ? { basis: null, basisNames: [], overlap: [] }
        : listSlotProposalOverlap(ctx.db, employerViewer(ctx.viewer), {
            candidatePersonId: detail.personId,
            seat: seatOf(detail),
            viewerPersonId: ctx.credential.personId,
          }).then(toSlotProposal),
    ]);
    // The no-schedule fact (D-139): the ONE rule the candidate's
    // engagement read and the employer decision queue's leg apply — present
    // while the company still needs to address the lack of a scheduled interview.
    const cancelledInterview = cancelledInterviewOf(detail.slots, terminal);
    return {
      candidacy: {
        ...toPipelineCandidacyDetail(detail),
        ...materialState,
        slotProposal,
        ...(cancelledInterview !== null && {
          cancelledInterview: {
            slotId: cancelledInterview.id,
            startsAt: cancelledInterview.startsAt.toISOString(),
            endsAt: cancelledInterview.endsAt?.toISOString() ?? null,
            cancelledAt: cancelledInterview.cancelledAt.toISOString(),
            cancelledBy: cancelledInterview.cancelledBy,
            candidateAvailabilityNote: cancelledInterview.candidateAvailabilityNote,
          },
        }),
      },
    };
  },
});

/**
 * Exactly one of `candidacyId`, `agreementId` and `jobId`, the job with the
 * person it is about, and on the two arms that name no record the one target
 * a seat without one can take: `declined`. Anything else is a caller bug,
 * refused before the handler (`passthrough`, ADR-0153).
 */
const transitionTargetInput = z
  .object({
    candidacyId: z.uuid().optional(),
    agreementId: z.uuid().optional(),
    jobId: z.uuid().optional(),
    personId: z.uuid().optional(),
    to: z.enum(EMPLOYER_TRANSITION_TARGETS),
  })
  .passthrough()
  .refine(
    (input) =>
      [input.candidacyId, input.agreementId, input.jobId].filter((id) => id !== undefined)
        .length === 1,
    { message: "exactly one of candidacyId, agreementId or jobId is required" },
  )
  .refine((input) => (input.jobId === undefined) === (input.personId === undefined), {
    message: "jobId and personId go together",
  })
  .refine((input) => input.candidacyId !== undefined || input.to === "declined", {
    message: "with agreementId or jobId the only target is declined",
  });

/** The selection an input without a `candidacyId` names; null when it names the record itself. */
function endedSelectionOf(input: {
  agreementId?: string | undefined;
  jobId?: string | undefined;
  personId?: string | undefined;
}): EndedSelection | null {
  if (input.agreementId !== undefined) {
    return { kind: "agreement", agreementId: input.agreementId };
  }
  if (input.jobId !== undefined && input.personId !== undefined) {
    return { kind: "job", jobId: input.jobId, personId: input.personId };
  }
  return null;
}

/** The one refusal for a person and a visible job without mutual interest — an unknown person included. */
function noSuchMutualInterest(): ToolRefusedError {
  return new ToolRefusedError(
    "no mutual interest between this person and this job",
    { code: "not_found" },
    { key: "not_found", values: { resource: "conversation_engagement" } },
  );
}

/** The one refusal for agreed terms the caller cannot end — unknown, another organization's, not answered proceed, or a seat that does not exist for them. */
function noSuchAgreedTerms(): ToolRefusedError {
  return new ToolRefusedError(
    "no such agreed terms in this organization",
    { code: "not_found" },
    { key: "not_found", values: { resource: "agreement" } },
  );
}

export const transitionCandidacyTool = defineTool({
  kind: "write",
  name: "transition_candidacy",
  scope: "pipeline",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Change the selection stage",
  description:
    "Advance or decline a candidate and notify the candidate. " +
    EMPLOYER_PUBLISHED_JOB_SENTENCE +
    " " +
    AGREED_TERMS_SEAT_CLAUSE +
    " No backward or terminal changes. Only candidates withdraw. Use convert_candidacy to " +
    "convert. Required screening aspects must be answered on the web. Moving to offered " +
    "requests a hidden name. Wait for disclosure before accepted and never retry " +
    "identity_closed on the person's behalf. Declining records no reason and allows future " +
    "matches. To decline before scheduling, use agreementId for terms the candidate accepted " +
    "or jobId and personId for mutual interest instead of candidacyId.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    candidacyId: z
      .uuid()
      .optional()
      .describe(
        "Selection ID from list_pipeline_candidacies candidacies[].candidacyId. Supply one of candidacyId, agreementId or jobId.",
      ),
    agreementId: z
      .uuid()
      .optional()
      .describe(
        "Agreement ID from get_employer_thread thread.agreement.id after the candidate chose to proceed. Only for declined. Omit candidacyId and jobId.",
      ),
    jobId: z
      .uuid()
      .optional()
      .describe(
        "Job ID from list_job_pipelines pipelines[].jobId for a mutual match. Use with personId and declined only. Omit candidacyId and agreementId.",
      ),
    personId: z
      .uuid()
      .optional()
      .describe(
        "Candidate ID from list_employer_threads threads[].candidatePersonId for the mutual match. Include only with jobId.",
      ),
    to: z
      .enum(EMPLOYER_TRANSITION_TARGETS)
      .describe(
        "The target state — employer edges only: forward moves plus declined. " +
          "withdrawn/converted are not reachable from this surface.",
      ),
  },
  outputSchema: {
    candidacy: candidacySnapshotSchema,
    transition: candidacyTransitionEventSchema.describe(
      "Selection change and a reference to who made it.",
    ),
    outcomeRecorded: z
      .boolean()
      .describe(
        "True when the company accepted or declined, recording a result. Other advances return false.",
      ),
  },
  refineInput: (input) => {
    transitionTargetInput.parse(input);
    return input;
  },
  publishedJob: async (input, ctx) => {
    if (input.candidacyId !== undefined) return await candidacyJobOf(ctx, input.candidacyId);
    if (input.jobId !== undefined) {
      // ADR-0149: a job the staff caller cannot see answers exactly as a job
      // that does not exist answers at the publish gate.
      const visible = await getJobPosting(
        ctx.db,
        employerViewer(ctx.viewer),
        staffJobViewer(ctx),
        input.jobId,
      );
      if (visible === null) {
        throw new ToolRefusedError("the job is not published", {
          code: "refused",
          reason: "job_not_published",
        });
      }
      return input.jobId;
    }
    // ADR-0149: agreed terms whose seat does not exist for the staff caller
    // answer exactly as terms nothing holds, before the seam is reached. The
    // agreed terms name no job: nothing for the publish gate to check.
    const seat = await readAgreementSeatAs(
      ctx.db,
      employerViewer(ctx.viewer).organizationId,
      input.agreementId ?? "",
      { personId: ctx.credential.personId },
    );
    if (!seat.visible) throw noSuchAgreedTerms();
    return null;
  },
  async handler(input, ctx) {
    const seat = endedSelectionOf(input);
    if (seat !== null) {
      // The arms that name the seat (`refineInput` proved the target
      // `declined`): the seam ends the running record, or opens one and ends
      // it when the seat holds none of this person yet.
      try {
        const ended = await endSelection(
          ctx.db,
          { side: "staff", organizationId: employerViewer(ctx.viewer).organizationId },
          { seat, actorToken: ctx.viewer.viewerToken },
        );
        return {
          candidacy: toCandidacySnapshot(ended.candidacy, {
            jobId: seat.kind === "job" ? seat.jobId : null,
            agreementId: seat.kind === "agreement" ? seat.agreementId : null,
          }),
          transition: toTransitionEvent(ended.transition),
          outcomeRecorded: ended.outcome !== null,
        };
      } catch (error) {
        if (error instanceof CandidacyRefusedError && error.reason === "agreement_not_available") {
          throw noSuchAgreedTerms();
        }
        if (error instanceof CandidacyRefusedError && error.reason === "job_not_available") {
          throw noSuchMutualInterest();
        }
        if (
          error instanceof InvalidCandidacyTransitionError ||
          error instanceof CandidacyRefusedError ||
          error instanceof EvaluationRequestRefusedError
        ) {
          throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
        }
        throw error;
      }
    }
    // `refineInput` proved it: an input that names no seat names the record.
    const candidacyId = input.candidacyId ?? "";
    // Resolved after the gate: the snapshot mirror needs the seat.
    const detail = await resolveCandidacy(ctx, candidacyId, NO_SUCH_CANDIDACY_MESSAGE);
    let result: TransitionCandidacyResult;
    try {
      // The actor is the credential's subject_token — the agent IS the acting
      // principal on the employer surface, matching the web board.
      result = await transitionCandidacy(ctx.db, staffRecordViewer(employerViewer(ctx.viewer)), {
        candidacyId,
        to: input.to,
        actorToken: ctx.viewer.viewerToken,
      });
    } catch (error) {
      // Invalid edges (naming from/to) and a concurrently vanished candidacy
      // surface verbatim because they are stable and non-leaky by construction.
      // The doc-decision recording refusals surface the same way:
      // the choke blocks a document-stage decision whose required aspects are
      // unanswered from EVERY caller, this tool included.
      if (
        error instanceof InvalidCandidacyTransitionError ||
        error instanceof CandidacyRefusedError ||
        error instanceof EvaluationRequestRefusedError
      ) {
        throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
      }
      throw error;
    }
    return {
      candidacy: toCandidacySnapshot(result.candidacy, {
        jobId: detail.jobId,
        agreementId: detail.agreementId,
      }),
      transition: toTransitionEvent(result.transition),
      outcomeRecorded: result.outcome !== null,
    };
  },
});

export const convertCandidacyTool = defineTool({
  kind: "write",
  name: "convert_candidacy",
  scope: "pipeline",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Register an accepted candidate as hired",
  description:
    "Register a hire after acceptance. " +
    "Omit endPriorEmployment unless the employer explicitly chooses to end the active employment identified by get_pipeline_candidacy. " +
    "A conflict alone does not authorize ending it. This is final. " +
    EMPLOYER_PUBLISHED_JOB_SENTENCE +
    " " +
    AGREED_TERMS_SEAT_CLAUSE,
  // idempotent (verified): re-convert refuses the invalid edge zero-write.
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    candidacyId: z
      .uuid()
      .describe("Accepted selection ID from list_pipeline_candidacies candidacies[].candidacyId."),
    startDate: z.iso
      .date()
      .optional()
      .describe(
        "Joining or transfer date (YYYY-MM-DD). Required with endPriorEmployment. Otherwise defaults to the conversion's UTC date.",
      ),
    title: z
      .string()
      .min(1)
      .max(STRING_SHORT_MAX_LENGTH)
      .optional()
      .describe("Role title for the employment record (non-empty); omit to leave unset."),
    endPriorEmployment: endPriorEmploymentSchema
      .optional()
      .describe(
        "Use candidacy.priorEmployment.id from get_pipeline_candidacy. Supply startDate. For internal_move set endDate to startDate. For resignation or termination use the departure date before startDate. Never end an employment before it began. Unbound keys cannot end one.",
      ),
    employmentType: employmentTypeSchema.optional(),
  },
  outputSchema: {
    candidacy: candidacySnapshotSchema,
    transition: candidacyTransitionEventSchema.describe(
      "Change from accepted to converted, with a reference to who registered the hire.",
    ),
    employment: employmentSnapshotSchema,
  },
  publishedJob: (input, ctx) => candidacyJobOf(ctx, input.candidacyId),
  async handler(input, ctx) {
    // Resolved after the gate: the snapshot mirror needs the seat.
    const detail = await resolveCandidacy(ctx, input.candidacyId, NO_SUCH_CANDIDACY_MESSAGE);
    let result: TransitionCandidacyResult;
    try {
      // The edge is fixed by the verb; date and tenure semantics remain in
      // the database seam.
      const staff = staffJobViewer(ctx);
      if (input.endPriorEmployment) {
        // Said from the call alone, before any employment is read.
        if (staff.personId === null) {
          throw new ToolRefusedError(
            "ending an employment requires a person-bound credential",
            { code: "forbidden", reason: "binding_required" },
            { key: "end_employment_needs_person" },
          );
        }
        if (input.startDate === undefined) {
          throw new ToolRefusedError("startDate is required with endPriorEmployment", {
            code: "refused",
            reason: "start_date_required",
          });
        }
        if (!validHireDates(input.endPriorEmployment, input.startDate)) {
          throw new EmploymentConflictError();
        }
      }
      const viewer = {
        ...staff,
        organizationId: employerViewer(ctx.viewer).organizationId,
      };
      result = await transitionCandidacy(ctx.db, viewer, {
        candidacyId: input.candidacyId,
        to: "converted",
        actorToken: ctx.viewer.viewerToken,
        employment: {
          ...(input.endPriorEmployment && { endPriorEmployment: input.endPriorEmployment }),
          ...(input.startDate !== undefined && { startDate: input.startDate }),
          ...(input.title !== undefined && { title: input.title }),
          ...(input.employmentType !== undefined && { employmentType: input.employmentType }),
        },
      });
    } catch (error) {
      if (
        error instanceof InvalidCandidacyTransitionError ||
        error instanceof EmploymentConflictError ||
        error instanceof CandidacyRefusedError
      ) {
        throw new ToolRefusedError(
          error.message,
          toolErrorPayloadFromDbError(error),
          error instanceof EmploymentConflictError && input.endPriorEmployment
            ? { key: "cannot_end_employment" }
            : undefined,
        );
      }
      throw error;
    }
    if (result.employment === null) {
      // Structurally unreachable: a converted transition always creates the
      // employment in the same transaction.
      throw new Error("converted transition returned no employment");
    }
    return {
      candidacy: toCandidacySnapshot(result.candidacy, {
        jobId: detail.jobId,
        agreementId: detail.agreementId,
      }),
      transition: toTransitionEvent(result.transition),
      employment: toEmploymentSnapshot(result.employment),
    };
  },
});

export const proposeInterviewSlotTool = defineTool({
  kind: "write",
  name: "propose_interview_slot",
  scope: "pipeline",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Propose an interview slot",
  description:
    "Propose one future interview slot without advancing selection. Check " +
    "slotProposal on get_pipeline_candidacy first. Any future start qualifies. Check " +
    "candidateAvailabilityFit for overlap. The candidate answers and the company uses " +
    "confirm_interview_slot. " +
    EMPLOYER_PUBLISHED_JOB_SENTENCE +
    " " +
    AGREED_TERMS_SEAT_CLAUSE,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    candidacyId: z
      .uuid()
      .describe("Selection ID from list_pipeline_candidacies candidacies[].candidacyId."),
    startsAt: isoDatetimeInput(
      "When the slot starts, ISO 8601 datetime — Z or ±hh:mm offset accepted, stored as UTC.",
    ),
    endsAt: isoDatetimeInput(
      "When the slot ends, ISO 8601 datetime — Z or ±hh:mm offset accepted, stored as UTC; " +
        "omit for open-ended.",
    ).optional(),
    contact: interviewSlotContactWriteSchema.optional(),
  },
  outputSchema: {
    slot: interviewSlotSnapshotSchema,
    candidateAvailabilityFit: candidateAvailabilityFitSchema,
  },
  publishedJob: (input, ctx) => candidacyJobOf(ctx, input.candidacyId),
  async handler(input, ctx) {
    let slot: InterviewSlot;
    try {
      slot = await proposeInterviewSlot(ctx.db, employerViewer(ctx.viewer), {
        candidacyId: input.candidacyId,
        startsAt: new Date(input.startsAt),
        ...(input.endsAt !== undefined && { endsAt: new Date(input.endsAt) }),
        ...(input.contact !== undefined && { contact: input.contact }),
      });
    } catch (error) {
      // Terminal candidacy and a concurrently vanished candidacy surface
      // verbatim because their typed messages are non-leaky by construction;
      // the interval refusals (reversed, or a start already passed) are the
      // caller's own instants, and the contact refusal is the choke's
      // backstop behind the input schema.
      if (
        error instanceof CandidacyNotActiveError ||
        error instanceof CandidacyRefusedError ||
        error instanceof InterviewSlotDateOrderError ||
        error instanceof InterviewSlotInPastError ||
        error instanceof InterviewSlotContactInvalidError
      ) {
        throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
      }
      throw error;
    }
    // The per-slot word (D-139): inside the candidate's registered
    // availability or not — the proposal stands either way.
    const { personId } = await resolveCandidacy(ctx, input.candidacyId, NO_SUCH_CANDIDACY_MESSAGE);
    const candidateAvailabilityFit = await candidateSlotFit(ctx.db, {
      candidatePersonId: personId,
      startsAt: slot.startsAt,
      endsAt: slot.endsAt,
    });
    return { slot: toInterviewSlotSnapshot(slot), candidateAvailabilityFit };
  },
});

export const confirmInterviewSlotTool = defineTool({
  kind: "write",
  name: "confirm_interview_slot",
  scope: "pipeline",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Confirm an interview slot",
  description:
    "Confirm a proposed slot. If declined, propose another or await a new reply. " +
    "Candidates and staff cannot attend overlapping confirmed interviews. A pending " +
    "verdict in this selection also blocks confirmation. Cancel before the start or " +
    "record the verdict after the end. Omit candidacyId or match the slot. " +
    EMPLOYER_PUBLISHED_JOB_SENTENCE +
    " " +
    AGREED_TERMS_SEAT_CLAUSE,
  // idempotent (verified): confirmed → confirmed is not a slot-machine edge — an identical replay refuses typed with zero writes.
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    candidacyId: z
      .uuid()
      .optional()
      .describe(
        "Optional selection ID from list_pipeline_candidacies candidacies[].candidacyId. The slot also identifies it.",
      ),
    slotId: z
      .uuid()
      .describe("Proposed slot ID from get_pipeline_candidacy candidacy.slots[].slotId."),
  },
  outputSchema: {
    slot: interviewSlotSnapshotSchema,
  },
  publishedJob: (input, ctx) => slotJobOf(ctx, input),
  async handler(input, ctx) {
    let slot: InterviewSlot;
    try {
      slot = await confirmInterviewSlot(ctx.db, employerViewer(ctx.viewer), {
        slotId: input.slotId,
      });
    } catch (error) {
      refuseSlotErrors(error);
    }
    return { slot: toInterviewSlotSnapshot(slot) };
  },
});

export const cancelInterviewSlotTool = defineTool({
  kind: "write",
  name: "cancel_interview_slot",
  scope: "pipeline",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Cancel an interview slot",
  description:
    "Cancel a proposed interview time or a confirmed one before it starts. " +
    "A second cancellation is refused. Once a confirmed interview starts, " +
    "interview_started means the time can no longer be changed or cancelled. " +
    "Cancel a confirmed time before confirming another. " +
    EMPLOYER_PUBLISHED_JOB_SENTENCE +
    " " +
    AGREED_TERMS_SEAT_CLAUSE +
    " candidacyId may be OMITTED (a slot proposed from the chat): the slot resolves " +
    "through its own selection record under the same per-job scope.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    candidacyId: z
      .uuid()
      .optional()
      .describe(
        "Optional selection ID from list_pipeline_candidacies candidacies[].candidacyId. The slot also identifies it.",
      ),
    slotId: z.uuid().describe("Slot ID from get_pipeline_candidacy candidacy.slots[].slotId."),
  },
  outputSchema: {
    slot: interviewSlotSnapshotSchema,
  },
  publishedJob: (input, ctx) => slotJobOf(ctx, input),
  async handler(input, ctx) {
    let slot: InterviewSlot;
    try {
      slot = await cancelInterviewSlot(ctx.db, employerViewer(ctx.viewer), {
        slotId: input.slotId,
      });
    } catch (error) {
      refuseSlotErrors(error);
    }
    return { slot: toInterviewSlotSnapshot(slot) };
  },
});

export const recordInterviewVerdictTool = defineTool({
  kind: "write",
  name: "record_interview_verdict",
  scope: "pipeline",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Record the interview result",
  description:
    "Record a completed interview's result during selection. Check that " +
    ENDED_INTERVIEW_SLOT_CLAUSE +
    ". passed means Pass (next round) and notifies the candidate without changing stage. declined ends selection " +
    "without a reason or separate notification and permits future matches. The latest " +
    "verdict wins while open. Use transition_candidacy for offered or accepted, which also " +
    "records a pass. " +
    EMPLOYER_PUBLISHED_JOB_SENTENCE +
    " " +
    AGREED_TERMS_SEAT_CLAUSE,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    candidacyId: z
      .uuid()
      .describe("Selection ID from list_pipeline_candidacies candidacies[].candidacyId."),
    slotId: z
      .uuid()
      .describe(
        "Completed interview slot ID from get_pipeline_candidacy candidacy.slots[].slotId.",
      ),
    verdict: interviewSlotEmployerVerdictSchema,
  },
  outputSchema: {
    slot: interviewSlotSnapshotSchema.describe(
      "Slot with the recorded result. Slot status stays unchanged. A decline also ends selection.",
    ),
  },
  publishedJob: (input, ctx) => slotJobOf(ctx, input),
  async handler(input, ctx) {
    let slot: InterviewSlot;
    try {
      // The actor is the credential's subject_token — the composed declined
      // transition's history row attributes to the acting agent, matching
      // transition_candidacy.
      slot = await recordInterviewVerdict(ctx.db, employerViewer(ctx.viewer), {
        slotId: input.slotId,
        verdict: input.verdict,
        actorToken: ctx.viewer.viewerToken,
      });
    } catch (error) {
      if (error instanceof InterviewNotDoneError || error instanceof CandidacyNotActiveError) {
        throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
      }
      refuseSlotErrors(error);
    }
    return { slot: toInterviewSlotSnapshot(slot) };
  },
});

export const transitionRequisitionTool = defineTool({
  kind: "write",
  name: "transition_requisition",
  scope: "pipeline",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Open, hold, fill or close a job's recruitment",
  description:
    "Move one job's requisition through its lifecycle: open ⇄ on_hold; open/on_hold → " +
    "filled or closed; filled/closed → open (reopen). " +
    EMPLOYER_PUBLISHED_JOB_SENTENCE +
    " Pausing or closing " +
    "makes a new selection record refuse to open immediately (not_accepting); existing " +
    "selections can still advance. An invalid transition returns " +
    "from and to.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    to: requisitionStateSchema.describe("New hiring status."),
  },
  outputSchema: {
    requisition: requisitionSnapshotSchema,
  },
  publishedJob: async (input, ctx) => {
    await requireVisibleJobPosting(ctx, input.jobId);
    return input.jobId;
  },
  async handler(input, ctx) {
    let requisition: Requisition;
    try {
      requisition = await transitionRequisition(
        ctx.db,
        employerViewer(ctx.viewer),
        staffJobViewer(ctx),
        {
          jobId: input.jobId,
          to: input.to,
          source: "mcp",
          operation: ctx.activity?.operation ?? null,
        },
      );
    } catch (error) {
      // The invalid edge (naming from/to) and a concurrently vanished job
      // surface verbatim because they are stable and non-leaky by construction.
      if (
        error instanceof InvalidRequisitionTransitionError ||
        error instanceof CandidacyRefusedError
      ) {
        throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
      }
      throw error;
    }
    return { requisition: toRequisitionSnapshot(requisition) };
  },
});
