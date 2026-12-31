import { isoDatetimeSchema } from "./iso-datetime";
import { z } from "zod";
import { writtenBy } from "./text-author";
import { JOB_CONTACT_PHONE_MAX_LENGTH, jobContactSchema } from "./job";
import {
  addStringLimitIssues,
  EMAIL_MAX_LENGTH,
  STRING_SHORT_MAX_LENGTH,
  type StringLimitRule,
} from "./string-limits";

/**
 * Interview-slot vocabulary. A slot holds a time that the company proposed,
 * the candidate's response and, after the interview, each side's result. A
 * candidacy has at most one UNDECIDED (no employer verdict yet) confirmed
 * slot (the partial unique in `@matchwire/db` is the backstop; recording the
 * previous interview's result releases the next confirm, and decided past
 * confirmed slots remain as the interviews' record — ADR-0122).
 * Deliberately tiny: no rounds, interviewers or scorecards. Slots are mutable, erasable operational
 * state — NOT capture; the funnel facts live in `candidacy_transitions`.
 */

export const interviewSlotStatusSchema = z
  .enum(["proposed", "confirmed", "cancelled"])
  .describe(
    "Interview status. One confirmed interview per selection can await a result. Completed interviews remain confirmed.",
  );
export type InterviewSlotStatus = z.infer<typeof interviewSlotStatusSchema>;

/**
 * The candidate's response to a PROPOSED slot: a MUTABLE attribute of the
 * slot row — latest wins — deliberately NOT a status. The status machine's
 * cancel edge is either party's verb before the start (`cancelInterviewSlot`
 * for the company, `cancelInterviewSlotForPerson` for the person); a
 * confirmed slot takes no re-response — the person's verb there is the
 * interview cancel (product canon §3 7–8, D-139). `null` on the row = no
 * response yet. An explicit "declined" refuses `confirmInterviewSlot` (the
 * minimal mutuality gate); silence and "accepted" never block, so shipped
 * flows are untouched on existing data.
 */
export const interviewSlotResponseSchema = z
  .enum(["accepted", "declined"])
  .describe(
    'Candidate response to an interview slot: "accepted" or "declined" (does not fit their schedule). Mutable — the latest response wins. A confirmed slot takes no response; the person\'s verb there is the interview cancel.',
  );
export type InterviewSlotResponse = z.infer<typeof interviewSlotResponseSchema>;

/**
 * The candidate's post-interview intent: a MUTABLE attribute of the
 * slot row — the `candidateResponse` posture, deliberately NOT a status and
 * NOT capture. `null` on the row = no intent recorded yet. "withdraw" rides
 * the same write as the composed `withdrawn` candidacy transition (the pair
 * verb is atomic), so a recorded "withdraw" always co-occurs with a terminal
 * candidacy.
 */
export const interviewSlotCandidateVerdictSchema = z
  .enum(["continue", "withdraw"])
  .describe(
    'Candidate post-interview intent: "continue" (stay in this selection process) or "withdraw" (leave it; ' +
      "co-occurs with the withdrawn transition).",
  );
export type InterviewSlotCandidateVerdict = z.infer<typeof interviewSlotCandidateVerdictSchema>;

/**
 * The employer's verdict on one completed interview: the pair twin
 * of {@link interviewSlotCandidateVerdictSchema}, same mutable-attribute
 * posture. "passed" leaves the candidacy state untouched — a first-
 * interview pass is the interview's RESULT, not a stage; offered/accepted
 * entries stamp it so the pair reading always closes on the slot row.
 * "declined" rides the same write as the composed `declined` transition.
 */
export const interviewSlotEmployerVerdictSchema = z
  .enum(["passed", "declined"])
  .describe(
    'Employer interview verdict: "passed" (state unchanged) or "declined" (' +
      "co-occurs with the declined transition).",
  );
export type InterviewSlotEmployerVerdict = z.infer<typeof interviewSlotEmployerVerdictSchema>;

/**
 * Which side cancelled a CONFIRMED interview: the side, not the person, so
 * the record survives a person's erasure (product canon §3 8: the
 * cancellation is recorded with who and when, reaches the other party as
 * that fact, and asks no reason). `null` on the row = the slot was never a
 * cancelled confirmed interview — a proposed slot's withdrawal, a recorded
 * reproposal and the expiry sweep all leave it null.
 */
export const interviewSlotCancelledBySchema = z
  .enum(["candidate", "employer"])
  .describe(
    'Which side cancelled the confirmed interview: "candidate" or "employer". Absent (null) when the slot was not a cancelled confirmed interview — a proposed slot\'s withdrawal and the expiry sweep record no side.',
  );
export type InterviewSlotCancelledBy = z.infer<typeof interviewSlotCancelledBySchema>;

/** Ceiling of the candidate's availability note on a slot: one short line, the profile's short-string budget. */
export const INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH = STRING_SHORT_MAX_LENGTH;

/**
 * The candidate's own words about when they are available — material for
 * the company's NEXT proposal, never a reason (the canon asks none). Written
 * beside a `declined` response and beside the person's cancellation of a
 * confirmed interview (the web field and the MCP tools carry it); trimmed,
 * and an empty string is the same as saying nothing (`null`). The write
 * boundary of `respondToInterviewSlot` and `cancelInterviewSlotForPerson`.
 */
export const interviewSlotAvailabilityNoteSchema = z
  .string()
  .trim()
  .max(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH)
  .transform((note) => (note === "" ? null : note))
  .describe(
    "The candidate's own words about the times that suit them, one short line — material for the company's next proposal, never a reason.",
  );

/** The slot facts {@link cancelledInterviewOf} reads — a subset of every slot row shape. */
export interface CancelledInterviewSlotFacts {
  id: string;
  status: InterviewSlotStatus;
  confirmedAt: Date | null;
  employerVerdict: InterviewSlotEmployerVerdict | null;
  cancelledAt: Date | null;
  cancelledBy: InterviewSlotCancelledBy | null;
}

/**
 * The ONE rule for "a cancelled interview stands in the schedule's place"
 * (D-139), shared by the candidate's engagement read, the company's
 * `get_pipeline_candidacy` and — as its SQL twin, pinned by integration
 * test — the employer decision queue's schedule arm: while the selection
 * continues (`ended` false), no live slot stands (nothing `proposed`, no
 * `confirmed` slot awaiting the employer's verdict) and the LAST confirmed
 * slot (latest `confirmedAt`, id as tie-break) was cancelled with its side
 * and instant recorded, that slot is the fact; otherwise null. New slots, a
 * new confirmation, the interview having happened, or the selection's end
 * all clear it.
 */
export function cancelledInterviewOf<S extends CancelledInterviewSlotFacts>(
  slots: readonly S[],
  ended: boolean,
): (S & { status: "cancelled"; cancelledAt: Date; cancelledBy: InterviewSlotCancelledBy }) | null {
  if (ended) return null;
  const live = slots.some(
    (slot) =>
      slot.status === "proposed" || (slot.status === "confirmed" && slot.employerVerdict === null),
  );
  if (live) return null;
  const lastConfirmed = slots
    .filter((slot) => slot.confirmedAt !== null)
    .sort(
      (a, b) =>
        (b.confirmedAt?.getTime() ?? 0) - (a.confirmedAt?.getTime() ?? 0) ||
        b.id.localeCompare(a.id),
    )[0];
  if (
    lastConfirmed === undefined ||
    lastConfirmed.status !== "cancelled" ||
    lastConfirmed.cancelledAt === null ||
    lastConfirmed.cancelledBy === null
  ) {
    return null;
  }
  const { cancelledAt, cancelledBy } = lastConfirmed;
  return { ...lastConfirmed, status: "cancelled", cancelledAt, cancelledBy };
}

/**
 * The declarative slot transition table (the ADR-0066 style: plain data +
 * pure helpers): proposed → confirmed | cancelled; confirmed → cancelled;
 * nothing leaves `cancelled`. Self-transitions never.
 */
export const INTERVIEW_SLOT_TRANSITIONS: Readonly<
  Record<InterviewSlotStatus, readonly InterviewSlotStatus[]>
> = {
  proposed: ["confirmed", "cancelled"],
  confirmed: ["cancelled"],
  cancelled: [],
};

export function canTransitionInterviewSlot(
  from: InterviewSlotStatus,
  to: InterviewSlotStatus,
): boolean {
  return INTERVIEW_SLOT_TRANSITIONS[from].includes(to);
}

/**
 * Path → ceiling table for a slot's stated contact (ADR-0153): the
 * posting's three `contact.*` ceilings, one level up — the value is the same
 * `JobContact` document, so the numbers are the posting's, and only the path
 * shortens. Single source for the write refinement and the length-error copy
 * (via `stringLimitForPath`).
 */
export const INTERVIEW_SLOT_CONTACT_STRING_LIMITS: ReadonlyArray<StringLimitRule> = [
  { path: ["phone"], max: JOB_CONTACT_PHONE_MAX_LENGTH },
  { path: ["email"], max: EMAIL_MAX_LENGTH },
  { path: ["note"], max: STRING_SHORT_MAX_LENGTH },
];

/**
 * The write boundary for a per-interview day-of contact (ADR-0217): the
 * posting's contact contract plus its ceilings. Both propose choke points
 * parse with this; the web form and the MCP verbs validate ahead of them so
 * the choke's typed refusal is the backstop, never the messenger. Read paths
 * keep the plain `jobContactSchema`.
 */
export const interviewSlotContactWriteSchema = jobContactSchema
  .safeExtend({
    email: jobContactSchema.shape.email.describe("Contact email address for the interview day."),
  })
  .superRefine((contact, context) => {
    addStringLimitIssues(context, contact, INTERVIEW_SLOT_CONTACT_STRING_LIMITS);
  })
  .describe(
    "The employer's day-of contact for THIS interview — phone and/or email (at least one) plus an optional one-line note. Omit it and the posting's contact is the day-of contact.",
  );

/**
 * One interview slot's scheduling state at the MCP boundary (mirror of
 * `@matchwire/db`'s `InterviewSlot`, `Date` → ISO string). Shared by the
 * employer pipeline tools and the candidate `get_selection` read — both
 * sides see the same slot shape, response fields included. It lives here to
 * avoid a candidacy ⇄ pipeline module cycle.
 */
export const interviewSlotSnapshotSchema = z
  .strictObject({
    slotId: z.uuid().describe("Interview slot ID for responding or managing the interview."),
    candidacyId: z.uuid().describe("Selection ID for this interview slot."),
    status: interviewSlotStatusSchema,
    startsAt: isoDatetimeSchema().describe("When the slot starts, ISO 8601 datetime (UTC)."),
    endsAt: isoDatetimeSchema()
      .nullable()
      .describe("When the slot ends, ISO 8601 datetime (UTC); null when open-ended."),
    candidateResponse: interviewSlotResponseSchema
      .nullable()
      .describe(
        "The candidate's latest response: accepted, declined, or null (no response yet). A declined slot refuses confirmation until the response changes.",
      ),
    respondedAt: isoDatetimeSchema()
      .nullable()
      .describe("When the latest response was recorded, ISO 8601 (UTC); null when unresponded."),
    candidateVerdict: interviewSlotCandidateVerdictSchema
      .nullable()
      .describe(
        "The candidate's post-interview intent: continue, withdraw, or null (not " +
          "recorded yet). Meaningful only once the confirmed slot's start has passed.",
      ),
    candidateVerdictAt: isoDatetimeSchema()
      .nullable()
      .describe("When the candidate intent was recorded, ISO 8601 (UTC); null when unrecorded."),
    employerVerdict: interviewSlotEmployerVerdictSchema
      .nullable()
      .describe(
        "The employer's verdict on the completed interview: passed, declined, or " +
          "null (not recorded yet).",
      ),
    employerVerdictAt: isoDatetimeSchema()
      .nullable()
      .describe("When the employer verdict was recorded, ISO 8601 (UTC); null when unrecorded."),
    contact: jobContactSchema
      .nullable()
      .describe(
        "Contact information supplied for this interview when proposed. If null, use the contact on the posting.",
      ),
    cancelledAt: isoDatetimeSchema()
      .nullable()
      .describe(
        "When a confirmed interview was cancelled, ISO 8601 (UTC) — recorded with who and when; a proposed slot's withdrawal and the expiry sweep leave it null.",
      ),
    cancelledBy: interviewSlotCancelledBySchema
      .nullable()
      .describe(
        "Which side cancelled the confirmed interview — recorded with who and when; a proposed slot's withdrawal and the expiry sweep leave it null.",
      ),
    candidateAvailabilityNote: writtenBy(
      "candidate",
      z.string().max(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH),
    )
      .nullable()
      .describe(
        "The candidate's own words about the times that suit them, written beside a declined response or beside their own cancellation of a confirmed interview; null when they said nothing.",
      ),
  })
  .describe(
    "Interview status, latest candidate response, results from both parties and who cancelled a confirmed interview and when. At most one confirmed interview per selection can await a result.",
  );
export type InterviewSlotSnapshotOutput = z.infer<typeof interviewSlotSnapshotSchema>;
