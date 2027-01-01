import { isoDatetimeSchema } from "./iso-datetime";
import { z } from "zod";
import { writtenBy } from "./text-author";
import { slotProposalSchema } from "./slot-proposal";
import {
  type CandidacyState,
  candidacyStateSchema,
  candidacyTransitionEventSchema,
} from "./candidacy";
import { sharedContactsSchema } from "./disclosure";
import {
  INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH,
  interviewSlotCancelledBySchema,
  interviewSlotSnapshotSchema,
} from "./interview-slot";
import { disclosedMaterialSchema, materialRequestSchema } from "./material-request";
import { requisitionStateSchema } from "./requisition";

/**
 * Output mirrors for the selection-pipeline MCP tools: `Date` → ISO
 * string at the MCP boundary. Compile-pinned in `packages/mcp` to the
 * `@matchwire/db` employer read-model types (`JobPipelineSummary` /
 * `EmployerCandidacyEntry` / `EmployerCandidacyDetail` / `InterviewSlot` /
 * `Requisition`) via typed conversion functions, so drift is a type error.
 * Additive exports only. Selection reads omit the candidate's persistent
 * `personToken`. Proposal tools can resolve the candidate from an open
 * chat's `threadId` after checking that the caller can still access it.
 */

const candidacyCountField = z
  .int()
  .min(0)
  .describe("Number of selections at this stage, including zero.");

/**
 * Compile-time exhaustive over the 8 candidacy states:
 * adding a state to `candidacyStateSchema` breaks this shape until the count
 * key is added too.
 */
const candidacyStateCountsShape = {
  applied: candidacyCountField,
  screening_passed: candidacyCountField,
  interviewing: candidacyCountField,
  offered: candidacyCountField,
  accepted: candidacyCountField,
  converted: candidacyCountField,
  withdrawn: candidacyCountField,
  declined: candidacyCountField,
} satisfies Record<CandidacyState, typeof candidacyCountField>;

export const candidacyStateCountsSchema = z
  .strictObject(candidacyStateCountsShape)
  .describe("Selection counts by stage, including zeros for all eight stages.");

/** One row of the organization's per-job funnel overview (mirror of `@matchwire/db`'s `JobPipelineSummary`). */
export const jobPipelineSummarySchema = z
  .strictObject({
    jobId: z.uuid().describe("Job ID for listing the selections in this pipeline."),
    title: writtenBy("company", z.string()).describe("Current job title."),
    published: z.boolean().describe("True for a published job, false for a draft."),
    requisitionState: requisitionStateSchema.describe(
      "Hiring status. A job starts open unless staff have set a different status.",
    ),
    counts: candidacyStateCountsSchema,
  })
  .describe(
    "Job title, publication status, hiring status and selection counts for all eight stages, including zeros.",
  );
export type JobPipelineSummaryOutput = z.infer<typeof jobPipelineSummarySchema>;

/** One candidacy on a job's pipeline board (mirror of `@matchwire/db`'s `EmployerCandidacyEntry`). */
export const pipelineCandidacyEntrySchema = z
  .strictObject({
    candidacyId: z.uuid().describe("Selection ID for opening or updating this selection."),
    personId: z
      .uuid()
      .describe(
        "Person ID for this applicant. Use it when a selection action requires a candidate ID.",
      ),
    personName: writtenBy("candidate", z.string()).describe(
      "Candidate's name while full disclosure is active, otherwise their anonymous name.",
    ),
    state: candidacyStateSchema,
    profileVersion: z
      .int()
      .min(1)
      .nullable()
      .describe("Profile version when the person applied, null if no version was available."),
    appliedAt: isoDatetimeSchema().describe("When selection opened (ISO 8601, UTC)."),
    stateChangedAt: isoDatetimeSchema().describe(
      "When the current state was entered, ISO 8601 datetime (UTC).",
    ),
    confirmedSlotStartsAt: isoDatetimeSchema()
      .nullable()
      .describe(
        "Start of the one confirmed interview that still awaits a company verdict (ISO 8601, UTC), otherwise null.",
      ),
  })
  .describe("One candidate in selection for this job.");
export type PipelineCandidacyEntryOutput = z.infer<typeof pipelineCandidacyEntrySchema>;

// `interviewSlotSnapshotSchema` lives in ./interview-slot because the
// candidate detail (`candidacy.ts`) shares it, and importing it from here
// would cycle (pipeline → candidacy → pipeline). Imported above; the package
// index still exports it.

/** The employer candidacy detail (mirror of `@matchwire/db`'s `EmployerCandidacyDetail` — minus `personToken`, deliberately). */
export const pipelineCandidacyDetailSchema = z
  .strictObject({
    ...pipelineCandidacyEntrySchema.shape,
    priorEmployment: z
      .strictObject({
        id: z
          .uuid()
          .describe(
            "ID of the active employment. Pass it as endPriorEmployment.id to convert_candidacy.",
          ),
        startDate: z.iso.date(),
      })
      .optional()
      .describe(
        "Active employment from a previous selection you can read. Use its ID only if the employer decides to end it when registering this hire.",
      ),
    jobId: z.uuid().nullable().describe("Job ID for this selection, null for agreed terms."),
    jobTitle: writtenBy("company", z.string())
      .nullable()
      .describe("Current job title, null for agreed terms without a posting."),
    jobPublished: z
      .boolean()
      .describe(
        "True if the job is published. False for drafts or agreed terms without a posting.",
      ),
    agreementId: z
      .uuid()
      .nullable()
      .describe("Agreement ID for this selection, null when it concerns a job."),
    threadId: z
      .uuid()
      .nullable()
      .describe("Chat ID for reading the discussion, null if the chat is unavailable."),
    requisitionState: requisitionStateSchema,
    transitions: z
      .array(candidacyTransitionEventSchema)
      .describe(
        "Selection history, oldest first. Opening the selection is separate from changes of stage.",
      ),
    slots: z
      .array(interviewSlotSnapshotSchema)
      .describe("Interview slots, earliest first and then by slot ID."),
    // The pair's material state — additive optional fields per
    // the contracts Parallel-Change rules.
    materialRequests: z
      .array(materialRequestSchema)
      .optional()
      .describe(
        "Material requests, including declines, newest first. Omitted if the company and candidate have no basis for a request.",
      ),
    disclosedMaterials: z
      .array(disclosedMaterialSchema)
      .optional()
      .describe(
        "The candidate materials the per-material disclosure gate currently opens toward this " +
          "organization — metadata only. Absent when nothing is disclosed.",
      ),
    // The contact values the candidate shared — the same additive optional
    // discipline; absent whole when neither channel is open.
    sharedContacts: sharedContactsSchema.optional(),
    // The slot-proposal overlap (D-139) — additive optional.
    slotProposal: slotProposalSchema.optional(),
    // The cancelled interview the no-schedule decision stands on (D-139) — additive optional,
    // present exactly while that decision
    // stands; the same rule (`cancelledInterviewOf`) and the same name the
    // candidate's engagement read carries.
    cancelledInterview: z
      .strictObject({
        slotId: z.uuid().describe("Slot ID of the confirmed interview that was cancelled."),
        startsAt: isoDatetimeSchema().describe("The cancelled interview's start, ISO 8601 (UTC)."),
        endsAt: isoDatetimeSchema()
          .nullable()
          .describe("Its end when one was stated, ISO 8601 (UTC)."),
        cancelledAt: isoDatetimeSchema().describe("When it was cancelled, ISO 8601 (UTC)."),
        cancelledBy: interviewSlotCancelledBySchema.describe(
          'Which side cancelled it: "candidate" or "employer" — always set here; either way the next slots are the company\'s to propose.',
        ),
        candidateAvailabilityNote: writtenBy(
          "candidate",
          z.string().max(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH),
        )
          .nullable()
          .describe(
            "The candidate's own words about the times that suit them, quoted as material for your next proposal — never a reason; null when they said nothing.",
          ),
      })
      .optional()
      .describe(
        "Present while the selection continues, no slot is proposed or awaiting a verdict, and the last confirmed interview was cancelled — by either side: the next slots come from the company, so this is your turn to propose_interview_slot (slotProposal shows the overlap first) or transition_candidacy to declined. Absent otherwise.",
      ),
  })
  .describe("Selection details including the job or agreed terms, chat, history and interviews.");
export type PipelineCandidacyDetailOutput = z.infer<typeof pipelineCandidacyDetailSchema>;

/** One job's seat state as a write result (mirror of `@matchwire/db`'s `Requisition` row). */
export const requisitionSnapshotSchema = z
  .strictObject({
    jobId: z.uuid().describe("ID of the job whose hiring status changed."),
    state: requisitionStateSchema,
  })
  .describe("Hiring status of the job after the change.");
export type RequisitionSnapshotOutput = z.infer<typeof requisitionSnapshotSchema>;
