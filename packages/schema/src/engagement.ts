import { z } from "zod";
import {
  ACTIVE_CANDIDACY_STATES,
  candidacyStateSchema,
  TERMINAL_CANDIDACY_STATES,
} from "./candidacy";
import { interestDirectionSchema, STRONG_INTEREST_KINDS } from "./interest";
import {
  INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH,
  interviewSlotCancelledBySchema,
  interviewSlotCandidateVerdictSchema,
  interviewSlotEmployerVerdictSchema,
  interviewSlotResponseSchema,
} from "./interview-slot";
import { jobContactSchema } from "./job";
import { jobFactsSchema } from "./job-facts";

/**
 * The engagement-ledger vocabulary: ONE row per active relationship. The unit is the seat: a job (one org in
 * Stage1) or the agreed terms. Rows are derived across the existing spines (candidacies / threads /
 * interests / interview_slots). A READ MODEL vocabulary: no table materializes it;
 * `@matchwire/db`'s `engagements.ts` parses every returned row against these contracts (ADR-0100 "only fetched
 * rows Zod-parsed").
 *
 * The four progress classifications (`ENGAGEMENT_STAGES`) are the SAME closed vocabulary the label module
 * (`candidate-journey-labels.ts`) displays — that module derives its `JOURNEY_STAGE_ORDER` from this enum, so
 * the value set and the canonical display order can never drift.
 */

/**
 * The four progress stages, in canonical display order: scheduling → meeting scheduled → meeting complete and
 * awaiting results → applied and in document screening. Closed set — a fifth
 * stage requires revising the shared vocabulary, not an isolated edit here. `offered` and `accepted`
 * deliberately fold into `awaiting`.
 */
export const ENGAGEMENT_STAGES = ["scheduling", "meeting", "awaiting", "screening"] as const;

/** One engagement's progress stage — the single TypeScript-side definition. */
export const engagementStageSchema = z
  .enum(ENGAGEMENT_STAGES)
  .describe(
    'Engagement stage: "scheduling" (arranging dates), "meeting" (an interview slot is confirmed), ' +
      '"awaiting" (met — awaiting the result; offered/accepted included), or "screening" (applied — in document screening).',
  );
export type EngagementStage = z.infer<typeof engagementStageSchema>;

/**
 * Who moves next — the closed 3-value enum. `your_agent` is
 * RESERVED: Stage1 derives no "your agent will act" from the read model
 * (standing delegations consume at gate-pass time under ADR-0109, not a
 * queryable plan), so {@link deriveNextActor} never returns it today; the
 * value stays reserved for a future queryable agent-plan source.
 */
export const ENGAGEMENT_NEXT_ACTORS = ["you", "their_agent", "your_agent"] as const;

export const engagementNextActorSchema = z
  .enum(ENGAGEMENT_NEXT_ACTORS)
  .describe(
    'Who moves next: "you", "their_agent" (the counterpart\'s agent), or "your_agent" ' +
      "(reserved, never derived in Stage1).",
  );
export type EngagementNextActor = z.infer<typeof engagementNextActorSchema>;

/**
 * How the engagement opened. Arm-based since mutual started opening the
 * conversation (ADR-0142): every candidacy-less row is a mutual pair and
 * reads `"interest"` whether or not its (auto-opened) thread exists;
 * `"conversation"` marks a candidacy that came through a conversation.
 * Additive growth only.
 */
export const engagementViaSchema = z
  .enum(["conversation", "apply", "interest"])
  .describe(
    'Origin: "interest" (a mutual pair without a candidacy — its conversation thread, when present, rides ' +
      'threadId), "conversation" (a candidacy with a job-subject thread — the pipeline came through a ' +
      'conversation), or "apply" (a candidacy with no thread).',
  );
export type EngagementVia = z.infer<typeof engagementViaSchema>;

/** The active-pipeline states (`ACTIVE_CANDIDACY_STATES`) as a type — the facts' domain. */
export type ActiveCandidacyState = (typeof ACTIVE_CANDIDACY_STATES)[number];

/**
 * The derivation facts: the candidacy state (or `null` for a
 * scout-only mutual pair with no candidacy) plus the job's interview-slot
 * situation. `hasOpenProposal` = a `proposed` slot with
 * `candidate_response IS NULL` (the decision-queue `slot` predicate).
 *
 * The future/past pair splits confirmed slots at the EFFECTIVE END
 * (`ends_at`, or `starts_at` + the default duration when null):
 * future ⇔ confirmed ∧ ¬INTERVIEW_DONE (scheduled OR currently running),
 * past ⇔ INTERVIEW_DONE. No gap: a running interview stays `meeting`.
 */
export interface EngagementFacts {
  candidacyState: ActiveCandidacyState | null;
  hasFutureConfirmedSlot: boolean;
  hasPastConfirmedSlot: boolean;
  hasOpenProposal: boolean;
  /** The candidate still needs to choose whether to continue after a completed interview. */
  hasPendingResultInput: boolean;
  /**
   * D-139: a cancelled interview stands in the schedule's place —
   * `cancelledInterviewOf` is non-null: the selection continues, no live slot
   * stands (nothing `proposed`, no `confirmed` slot awaiting the employer's
   * verdict) and the LAST confirmed slot was cancelled by either side. The
   * next slots come from the company (product canon §3 8), so the stage is
   * the schedule's wait, never the screening it would otherwise fall back to.
   */
  hasCancelledInterview: boolean;
}

/**
 * The four-stage progress mapping table — rows first-match-wins, top to bottom:
 *
 * | # | condition                                                        | stage        |
 * |---|------------------------------------------------------------------|--------------|
 * | 1 | a confirmed slot's effective end lies ahead (scheduled/running)  | `meeting`    |
 * | 2 | candidacy `offered`/`accepted` (offer or recorded acceptance) | `awaiting`   |
 * | 3 | a cancelled interview stands, no live slot (D-139)      | `scheduling` |
 * | 4 | confirmed slots exist but all effective-ended (awaiting results) | `awaiting`   |
 * | 5 | open proposal, or `screening_passed`/`interviewing`, or scout-only | `scheduling` |
 * | 6 | candidacy `applied` with no slots                                | `screening`  |
 *
 * Row 3 sits ABOVE the past-confirmed row: a cancelled interview is only a
 * fact while no confirmed slot awaits the employer's verdict, so a decided
 * first interview followed by a cancelled second one is the schedule's wait,
 * not "awaiting results". Rows 2 and 4 answer alike, so the ordering keeps
 * every pre-existing input's answer.
 */
export function deriveEngagementStage(facts: EngagementFacts): EngagementStage {
  if (facts.hasFutureConfirmedSlot) return "meeting";
  if (facts.candidacyState === "offered" || facts.candidacyState === "accepted") {
    return "awaiting";
  }
  if (facts.hasCancelledInterview) return "scheduling";
  if (facts.hasPastConfirmedSlot) return "awaiting";
  if (
    facts.hasOpenProposal ||
    facts.candidacyState === "screening_passed" ||
    facts.candidacyState === "interviewing" ||
    facts.candidacyState === null
  ) {
    return "scheduling";
  }
  // Row 6 — the remaining active state is exactly `applied`.
  return "screening";
}

/**
 * The next-actor derivation table — first-match-wins:
 *
 * | situation                                              | nextActor     |
 * |-------------------------------------------------------------|---------------|
 * | open proposal (awaiting your response)                      | `you`         |
 * | candidacy `offered` (the person replies directly)              | `you`         |
 * | stage `meeting` (you are the attendee)                      | `you`         |
 * | `awaiting` with your result input still open    | `you`         |
 * | cancelled interview standing (proposal-less `scheduling`, D-139) | `their_agent` |
 * | `awaiting` (input recorded) / `screening` / proposal-less `scheduling` | `their_agent` |
 *
 * While awaiting results, missing input from you means `you`.
 * Once only the other side's input is missing, use `their_agent`.
 * No input maps to `your_agent` in Stage1 (see {@link ENGAGEMENT_NEXT_ACTORS}).
 */
export function deriveNextActor(facts: EngagementFacts): EngagementNextActor {
  if (facts.hasOpenProposal) return "you";
  if (facts.candidacyState === "offered") return "you";
  const stage = deriveEngagementStage(facts);
  if (stage === "meeting") return "you";
  if (stage === "awaiting" && facts.hasPendingResultInput) return "you";
  return "their_agent";
}

/**
 * The seat a ledger row hangs off — a job, or the agreed terms (ADR-0229):
 * exactly one of the two ids is set, the `requisitions_seat_check` posture
 * on the read side.
 */
export function hasExactlyOneSeat(row: {
  jobId: string | null;
  agreementId: string | null;
}): boolean {
  return (row.jobId === null) !== (row.agreementId === null);
}

export const SEAT_MESSAGE = "exactly one of jobId / agreementId names the seat";

/**
 * One ledger row, keyed by its seat. The read is scoped to the person, not to
 * one organization: the company and job names resolve at read time through the
 * seat's job or agreed terms.
 */
export const engagementSchema = z
  .strictObject({
    jobId: z
      .uuid()
      .nullable()
      .describe(
        "The ledger key (jobs.id) — Stage1: job ⇒ one org, one seat; null when the seat is the agreed terms.",
      ),
    /**
     * The seat's agreed terms (ADR-0229) when the candidacy hangs off them
     * rather than a job. A candidacy-less arm (scout, interest) always names
     * a job.
     */
    agreementId: z
      .uuid()
      .nullable()
      .describe(
        "agreements.id when the seat is the agreed terms instead of a job; null on a job seat.",
      ),
    companyName: z.string().describe("Counterpart organization name (read-time join)."),
    jobTitle: z
      .string()
      .nullable()
      .describe("Job title; null when the job row is gone or the seat names no job."),
    via: engagementViaSchema,
    candidacyState: z.enum(ACTIVE_CANDIDACY_STATES).nullable(),
    stage: engagementStageSchema,
    nextActor: engagementNextActorSchema,
    latestEventAt: z
      .date()
      .describe("GREATEST across messages / state_changed_at / slots / interests."),
    threadId: z
      .uuid()
      .nullable()
      .describe("The conversation thread, when one exists (→ /conversations/:conversationId)."),
    /**
     * The awaiting stage's open half, carried so the home card can say
     * "answer whether to continue" with the same rule the engagement page
     * derives from its slot — one fact, the same on a job seat and on the
     * agreed terms. Always false on the candidacy-less arms.
     */
    hasPendingResultInput: z
      .boolean()
      .describe(
        "The completed interview still awaits the person's own continue/withdraw input; false on scout-only rows.",
      ),
    /**
     * The schedule's wait after a cancellation (D-139), carried so
     * the home card says "waiting for the company's next slots" with the
     * same rule the engagement page derives from its slots — the SQL twin
     * of `cancelledInterviewOf`. Always false on the candidacy-less arms.
     */
    hasCancelledInterview: z
      .boolean()
      .describe(
        "The last confirmed interview was cancelled and no new slot has arrived yet; false on scout-only rows.",
      ),
  })
  .refine(hasExactlyOneSeat, { message: SEAT_MESSAGE })
  .describe(
    "One in-progress engagement, keyed by its seat (a job, or the agreed terms), across the scout and apply arms.",
  );
export type Engagement = z.infer<typeof engagementSchema>;

/**
 * One ended-item row: a TERMINAL candidacy, keyed by its seat like the ledger. A DELIBERATELY different shape from
 * {@link engagementSchema} — no `stage`/`nextActor`/`via`/slot facts (an ended relation has no next action), carrying
 * `endState`/`endedAt` instead; mixing a nullable `stage` into `Engagement` would push an ended branch onto
 * every existing caller (spec Design notes). Company/job names resolve at read time through the seat, same as the
 * ledger row.
 */
export const endedEngagementSchema = z
  .strictObject({
    jobId: z
      .uuid()
      .nullable()
      .describe(
        "The ledger key (jobs.id) — same unit as the active board; null when the seat is the agreed terms.",
      ),
    /** The seat's agreed terms (ADR-0229); exactly one of `jobId` / `agreementId` is set. */
    agreementId: z
      .uuid()
      .nullable()
      .describe(
        "agreements.id when the seat is the agreed terms instead of a job; null on a job seat.",
      ),
    /** The agreement's chat — the agreement seat's door; null on a job seat (its door is the ledger page). */
    threadId: z
      .uuid()
      .nullable()
      .describe(
        "The agreed terms' conversation (→ /conversations/:conversationId); null on a job seat.",
      ),
    companyName: z.string().describe("Counterpart organization name (read-time join)."),
    jobTitle: z
      .string()
      .nullable()
      .describe("Job title; null when the job row is gone or the seat names no job."),
    endState: z
      .enum(TERMINAL_CANDIDACY_STATES)
      .describe('How it ended: "converted", "withdrawn", or "declined".'),
    endedAt: z
      .date()
      .describe("The final transition time (candidacies.state_changed_at — terminal, so last)."),
  })
  .refine(hasExactlyOneSeat, { message: SEAT_MESSAGE })
  .describe("One ended engagement: a terminal candidacy on the home board's collapsed lane.");
export type EndedEngagement = z.infer<typeof endedEngagementSchema>;

/** Timeline actors: the two real sides. `your_agent` never appears in entries. */
export const engagementTimelineActorSchema = z
  .enum(["you", "their_agent"])
  .describe('Which side acted: "you" or "their_agent" (the counterpart\'s agent).');

const entryCommonFields = {
  /**
   * Stable per-source id (`<row uuid>` — slot rows split into
   * `<uuid>:proposed` / `<uuid>:responded`); the `(occurredAt ASC, id ASC)`
   * tiebreaker.
   */
  id: z.string().min(1),
  occurredAt: z.date(),
  actor: engagementTimelineActorSchema,
} as const;

/**
 * One timeline entry in the four-source table, discriminated on `source`. Weak-verb interests never appear
 * (ADR-0084: structurally private). No entry carries a decision marker,
 * so this timeline draws no amber.
 */
export const engagementTimelineEntrySchema = z
  .discriminatedUnion("source", [
    z.strictObject({
      source: z.literal("transition"),
      ...entryCommonFields,
      toState: candidacyStateSchema,
    }),
    z.strictObject({
      source: z.literal("message"),
      ...entryCommonFields,
      /** Read-time truncation, never persisted (ADR-0069). */
      snippet: z.string(),
    }),
    z.strictObject({
      source: z.literal("interest"),
      ...entryCommonFields,
      kind: z.enum(STRONG_INTEREST_KINDS),
      direction: interestDirectionSchema,
    }),
    z.strictObject({
      source: z.literal("slot"),
      ...entryCommonFields,
      /**
       * The slot's moments: the proposal, the candidate's response, the
       * confirmation, and — for a CONFIRMED interview only — its
       * cancellation (product canon §3 8: the pair of rows both rooms keep;
       * a proposed slot's withdrawal is no entry).
       */
      event: z.enum(["proposed", "responded", "confirmed", "cancelled"]),
      startsAt: z.date(),
      endsAt: z.date().nullable(),
      /** The candidate's response — present on `responded` entries only. */
      response: interviewSlotResponseSchema.nullable(),
      /** Which side cancelled — present on `cancelled` entries only. */
      cancelledBy: interviewSlotCancelledBySchema.nullable(),
      /** The candidate's own words about the times that suit them — on `cancelled` entries when written. */
      availabilityNote: z.string().max(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH).nullable(),
    }),
  ])
  .describe("One timeline event across the four sources, (occurredAt, id) ascending.");
export type EngagementTimelineEntry = z.infer<typeof engagementTimelineEntrySchema>;

/**
 * The opened ledger page returned by `getEngagementTimeline`: header facets plus the merged 4-source entries.
 * Readable after the relationship ends (terminal candidacy / dissolved mutual) — `ended: true`, with
 * `stage`/`nextActor` null (no next action on a closed relation).
 */
export const engagementTimelineSchema = z
  .strictObject({
    jobId: z.uuid(),
    companyName: z.string(),
    /**
     * Job facts — the shared {@link jobFactsSchema} fragment for the rail card. `null` ⇔ the job
     * row is gone because capture outlives the job.
     */
    job: jobFactsSchema.nullable(),
    via: engagementViaSchema,
    ended: z.boolean(),
    /**
     * When the pair's sharing-end clock closes: last engagement end
     * + `SHARING_END_GRACE_DAYS`, present only while EVERY engagement of the
     * (person, organization) pair has ended. Null while any pair engagement is
     * active — a partially ended pair shows no grace wording.
     */
    shareEndsAt: z.date().nullable(),
    stage: engagementStageSchema.nullable().describe("Null iff ended."),
    nextActor: engagementNextActorSchema.nullable().describe("Null iff ended."),
    threadId: z.uuid().nullable(),
    candidacyId: z.uuid().nullable(),
    candidacyState: candidacyStateSchema.nullable(),
    /** When the person applied (apply-origin rail block); null for scout-only. */
    appliedAt: z.date().nullable(),
    /**
     * Only the undecided slot is unique. Use the latest confirmed start for the schedule
     * and show both parties' answers while waiting. Rejections follow the terminal
     * transition (ADR-0084).
     */
    confirmedSlot: z
      .strictObject({
        /** The slot (`interview_slots.id`) — the ICS download link's key. */
        id: z.uuid(),
        startsAt: z.date(),
        endsAt: z.date().nullable(),
        candidateVerdict: interviewSlotCandidateVerdictSchema.nullable(),
        candidateVerdictAt: z.date().nullable(),
        employerVerdict: interviewSlotEmployerVerdictSchema.nullable(),
        employerVerdictAt: z.date().nullable(),
        /**
         * The employer's day-of contact beside the confirmed schedule — the
         * posting's stated contact read at load, null when the posting states
         * none (ADR-0216). A per-interview override, when it arrives, changes
         * only what resolves here, never the face.
         */
        employerContact: jobContactSchema.nullable(),
      })
      .nullable(),
    /**
     * The cancelled interview the rail speaks of in the confirmed card's
     * place (D-043, D-139): set while the selection continues, no live slot
     * (proposed, or confirmed and undecided) stands, and the LAST confirmed
     * slot was cancelled — null as soon as new slots arrive, the selection
     * ends, or nothing was ever cancelled.
     */
    cancelledInterview: z
      .strictObject({
        startsAt: z.date(),
        endsAt: z.date().nullable(),
        cancelledBy: interviewSlotCancelledBySchema,
        availabilityNote: z.string().max(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH).nullable(),
        /** Whether the words became registered availability at save time — the card's sentence. */
        availabilityRegistered: z.boolean(),
      })
      .nullable(),
    entries: z.array(engagementTimelineEntrySchema),
  })
  .describe("The opened engagement: header facets + the merged event timeline.");
export type EngagementTimeline = z.infer<typeof engagementTimelineSchema>;
