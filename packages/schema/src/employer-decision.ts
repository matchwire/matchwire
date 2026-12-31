import { z } from "zod";
import { writtenBy } from "./text-author";
import { candidacyStateSchema } from "./candidacy";
import { type CANDIDATE_DECISION_KINDS, matchFitByAxisSchema } from "./candidate-decision";
import {
  INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH,
  interviewSlotCancelledBySchema,
  interviewSlotCandidateVerdictSchema,
  interviewSlotStatusSchema,
} from "./interview-slot";

/**
 * The employer decision-queue vocabulary: ONE queue of "decisions waiting on the team", derived across the
 * shipped spines — open evaluation requests, accepted-but-unconfirmed interview slots,
 * unhandled candidate-side inbox threads, and candidacies awaiting an employer decision. The queue is a READ MODEL: no
 * table materializes it, and deciding goes through the EXISTING
 * verbs (`saveCandidateEvaluation` / `confirmInterviewSlot` / `postMessage` /
 * `transitionCandidacy`).
 *
 * The employer queue's one axis the candidate twin in `candidate-decision.ts` does not have is the ADDRESSEE:
 * every decision is routed to specific staff. Decisions without addressees and decisions sent to everyone do
 * not exist, so every entry carries a structurally NON-EMPTY {@link DecisionAddressee} list. `@matchwire/db`'s
 * `decision-queue.ts` parses every returned row against these contracts (ADR-0100 "only fetched rows
 * Zod-parsed"); the home/decisions UI attaches display labels to {@link EMPLOYER_DECISION_KINDS}.
 */

/**
 * Decisions that keep someone waiting come first. A match comes last because
 * the candidate expects no reply yet (ADR-0235 §5). The UI supplies the labels.
 */
export const EMPLOYER_DECISION_KINDS = [
  "schedule",
  "reply",
  "advance",
  "evaluate",
  "matched",
] as const;

/** `kind` of one queued decision — the single TypeScript-side definition. */
export const employerDecisionKindSchema = z
  .enum(EMPLOYER_DECISION_KINDS)
  .describe(
    'Employer decision kind: "schedule" (confirming the interview schedule), "reply" (replying to the candidate), "advance" (whether to advance the selection), "evaluate" (answering an evaluation request), or "matched" (a matched candidate — propose or pass).',
  );
export type EmployerDecisionKind = z.infer<typeof employerDecisionKindSchema>;

/**
 * The kinds the staff `/org/decisions` boundary DECIDES on (`_action=decide`): it accepts these kinds
 * alone, and the candidate's `/decisions` refuses them because its own vocabulary does not
 * know them, so this set must never intersect the candidate realm's
 * `CANDIDATE_DECISION_KINDS` — `employer-decision.test.ts` pins the disjointness. `evaluate` decides on its
 * own page, so it is not here.
 */
export const EMPLOYER_DECIDE_KINDS = [
  "schedule",
  "reply",
  "advance",
  "matched",
] as const satisfies readonly Exclude<
  EmployerDecisionKind,
  (typeof CANDIDATE_DECISION_KINDS)[number]
>[];

/** A readonly non-empty array — the TS mirror of the Zod `.nonempty()` floor. */
export type NonEmptyArray<T> = readonly [T, ...T[]];

/**
 * One resolved addressee — persons-joined at read time so callers get
 * display names in the `JobStaffPerson` shape.
 */
export const decisionAddresseeSchema = z
  .strictObject({
    personId: z.uuid().describe("persons.id — the staff member whose turn this is."),
    name: writtenBy("company", z.string()).describe(
      "Display name at read time (organization-scoped persons join).",
    ),
  })
  .describe("One resolved decision addressee (persons-joined, display-ready).");
export type DecisionAddressee = z.infer<typeof decisionAddresseeSchema>;

/**
 * Who the decision is about — the candidate + job facets, resolved by
 * organization-scoped join at read time (intra-organization operational read, no
 * `disclosure_events` row because this is an intra-organization operational read).
 */
export const employerDecisionSubjectSchema = z
  .strictObject({
    candidateName: writtenBy("candidate", z.string())
      .nullable()
      .describe(
        "The candidate's display name at read time; null when erased or when the " +
          "decision bundles several candidates (a multi-item evaluate).",
      ),
    /**
     * The candidate room's door key: the queue's schedule/advance/reply arms
     * carry the FK they already read; a ONE-item evaluate (the post-interview
     * workflow's shape) carries its single candidate too, while a bundle and
     * the decided-record log (no surface doors off a settled record) stay
     * null — same null classes as `candidateName`, never wider disclosure (an
     * id resolves only through a gated room or the evaluation page's blind
     * panel).
     */
    personId: z
      .uuid()
      .nullable()
      .describe(
        "persons.id of the decision's single candidate; null on a multi-item " +
          "evaluate and on the decided-record log.",
      ),
    jobTitle: writtenBy("company", z.string())
      .nullable()
      .describe("Job title at read time; null when the job row is gone or the axis is a sentinel."),
  })
  .describe("The decision's subject facets: candidate name + job title, read time.");

const commonDecisionFields = {
  /**
   * When the decision ARRIVED — the queue's sort key, newest arrival first. Immutable per entry except
   * `reply`, whose computed key is the latest candidate-side message (a new message IS a re-arrival that
   * floats back to the top — the `listEmployerThreadsPage` activity-key precedent).
   */
  waitingSince: z.date().describe("When the decision arrived (the queue sorts on it, DESC)."),
  jobId: z.uuid().nullable().describe("The decision's job; null on a subjectless thread."),
  /**
   * The resolved addressees — STRUCTURALLY non-empty. A decision without an
   * addressee does not exist; an entry whose addressees resolve empty never
   * leaves the database layer. A tuple-with-rest, NOT `.nonempty()`: zod v4's
   * `.nonempty()` refuses at runtime but leaves the inferred TS type a plain
   * array — the tuple makes the {@link NonEmptyArray} floor COMPILE-level
   * and is pinned by the type assertions in `employer-decision.test.ts`.
   * Everyone listed sees the same entry; one decision clears it for all
   * because the decision itself is shared.
   */
  addressees: z
    .tuple([decisionAddresseeSchema], decisionAddresseeSchema)
    .describe("Resolved addressees, non-empty by construction."),
  subject: employerDecisionSubjectSchema,
} as const;

/**
 * One `schedule` decision, in one of two shapes. The decision UNIT is the
 * candidacy (confirmation is at-most-one per candidacy — the partial-unique
 * posture). The confirm shape: an active candidacy with candidate-accepted,
 * still-unconfirmed proposed slots (`slots` non-empty, `cancelled` null).
 * The no-schedule shape (D-139): the selection continues, no live slot
 * stands (nothing proposed, no undecided confirmation) and the last
 * confirmed interview was cancelled — by either side, since the next slots
 * come from the company either way (product canon §3 8) — so the company
 * decides between proposing new slots and passing (`slots` empty,
 * `cancelled` set). Exactly one shape holds; the refine pins it.
 */
export const employerScheduleDecisionSchema = z
  .strictObject({
    kind: z.literal("schedule"),
    /** The candidacy the slots belong to (`candidacies.id`) — the decision unit. */
    ref: z.uuid().describe("candidacies.id — confirm among ITS accepted slots."),
    ...commonDecisionFields,
    slots: z
      .array(
        z.strictObject({
          slotId: z.uuid().describe("interview_slots.id — confirm_interview_slot's target."),
          startsAt: z.date(),
          endsAt: z.date().nullable(),
        }),
      )
      .describe(
        "The candidacy's accepted unconfirmed proposed slots, starts_at ascending; empty exactly when `cancelled` is set.",
      ),
    /**
     * The cancelled confirmed interview the no-schedule shape stands on —
     * the fact line's material. Defaulted so the confirm shape's older wire
     * parses unchanged.
     */
    cancelled: z
      .strictObject({
        startsAt: z.date(),
        cancelledAt: z.date().describe("When it was cancelled (= waitingSince)."),
        cancelledBy: interviewSlotCancelledBySchema,
        // unbounded-string: server-derived OUTPUT — persons.name joined at read time (the addressee's `name` precedent), never a caller input — no boundary ceiling to enforce (ADR-0153).
        actorName: z
          .string()
          .nullable()
          .describe(
            "The staff member who cancelled, display name at read time — employer side only; null on the candidate's cancellation and when the person is unresolvable (no invented names).",
          ),
        candidateAvailabilityNote: writtenBy(
          "candidate",
          z.string().max(INTERVIEW_SLOT_AVAILABILITY_NOTE_MAX_LENGTH),
        )
          .nullable()
          .describe(
            "The candidate's own words about the times that suit them, quoted as material for the next proposal — never a reason; null when they said nothing.",
          ),
      })
      .nullable()
      .default(null)
      .describe(
        "The cancelled confirmed interview when no schedule stands (the no-schedule shape); null on the confirm shape.",
      ),
  })
  .refine((decision) => decision.slots.length > 0 !== (decision.cancelled !== null), {
    message: "exactly one of slots / cancelled carries the schedule decision",
    path: ["cancelled"],
  })
  .describe(
    "A schedule decision: candidate-accepted slots awaiting the employer's confirm, or — after a confirmed interview was cancelled and no slot stands — the company's choice between proposing new slots and passing.",
  );
export type EmployerScheduleDecision = z.infer<typeof employerScheduleDecisionSchema>;

/**
 * One `reply` decision: an unhandled inbox thread whose latest message is
 * candidate-side — the ball is in the employer's court.
 */
export const employerReplyDecisionSchema = z
  .strictObject({
    kind: z.literal("reply"),
    /** The thread (`threads.id`) — the reply surface's target. */
    ref: z.uuid().describe("threads.id — the unhandled candidate-side thread."),
    ...commonDecisionFields,
    latestMessageAt: z
      .date()
      .describe("When the latest candidate-side message arrived (= waitingSince)."),
    preview: z
      .string()
      .nullable()
      .describe(
        "Latest-message preview, truncated at read time (never persisted — ADR-0069); " +
          "null when no message body remains.",
      ),
  })
  .describe("A reply decision: an open thread whose latest message is the candidate's.");
export type EmployerReplyDecision = z.infer<typeof employerReplyDecisionSchema>;

/**
 * One `advance` decision: an active candidacy whose next move is the employer's selection decision — `applied`
 * without a completed interview (document screening), a pre-offer state (`PRE_OFFER_CANDIDACY_STATES`) with a
 * completed, employer-unverdicted interview (the post-interview decision — the leg is the slot fact, not the
 * `interviewing` stamp), or `offered`/`accepted` stalled past the conversion-nudge threshold (the
 * ledger-completion legs). A `screening_passed` state without a completed interview belongs to
 * scheduling.
 */
export const employerAdvanceDecisionSchema = z
  .strictObject({
    kind: z.literal("advance"),
    ref: z.uuid().describe("candidacies.id — transition_candidacy's target."),
    ...commonDecisionFields,
    state: candidacyStateSchema.describe("The current state the judgment starts from."),
    /**
     * The completed, employer-unverdicted confirmed slot the judgment is
     * about. Non-null EXACTLY when such a slot exists on a
     * pre-offer candidacy — the post-interview leg, whatever the state stamp
     * (`applied` included: the first interview runs on the record the room
     * opened) — and null on the document-screening (`applied`
     * without one) and stalled `offered`/`accepted` (conversion-nudge) legs. Carries the
     * candidate's intent pair half for the queue
     * card's chip (wants to continue or no response, B4).
     */
    doneSlot: z
      .strictObject({
        slotId: z.uuid().describe("interview_slots.id — record_interview_verdict's target."),
        candidateVerdict: interviewSlotCandidateVerdictSchema
          .nullable()
          .describe("The candidate's recorded intent; null = not yet entered."),
        candidateVerdictAt: z
          .date()
          .nullable()
          .describe("When the candidate intent was recorded; null when unrecorded."),
      })
      .nullable()
      .describe(
        "The completed, employer-unverdicted slot when one exists on a pre-offer candidacy (the post-interview leg, independent of the state stamp); null on the document-screening and conversion-nudge legs.",
      ),
    /**
     * How many doc-lane aspects the job's evaluation form defines.
     * Supplied on the `applied` leg only (0 elsewhere): >0 steers the card
     * from inline verbs to the decision detail — the aspects can only be
     * answered where they render; 0 keeps today's inline pair. Defaulted so
     * older wire shapes parse unchanged.
     */
    docAspectCount: z
      .int()
      .nonnegative()
      .default(0)
      .describe("Doc-lane aspect definitions on the job (document-screening leg; 0 elsewhere)."),
    /**
     * The post-interview leg's evaluation-collection summary:
     * how many assigned evaluators have submitted their assessments — read from the ledger
     * at query time (a stored summary sentence would go stale), the card's
     * ONLY body line beside the door. `null` on every other leg AND when no
     * evaluator was assigned (the card then shows the door alone, never "0/0").
     * Defaulted so older wire shapes parse unchanged.
     */
    evaluationProgress: z
      .strictObject({
        evaluated: z
          .int()
          .nonnegative()
          .describe("Number of submitted evaluations (evaluated_at is non-null)."),
        total: z
          .int()
          .positive()
          .describe(
            "Total number of evaluations expected for the interview slot, including those submitted.",
          ),
      })
      .nullable()
      .default(null)
      .describe(
        "The post-interview leg's collection summary; null elsewhere or when nothing was filed.",
      ),
  })
  .describe(
    "An advance decision awaiting the employer's selection judgment: applied awaiting document screening, a pre-offer candidacy with a completed employer-unverdicted interview (the leg is the slot fact, not the state stamp), or one stalled in offered/accepted.",
  );
export type EmployerAdvanceDecision = z.infer<typeof employerAdvanceDecisionSchema>;

/**
 * One `evaluate` decision: an open evaluation request addressed to its
 * evaluator. This is the only kind an `evaluator`-role seat receives.
 */
export const employerEvaluateDecisionSchema = z
  .strictObject({
    kind: z.literal("evaluate"),
    ref: z.uuid().describe("evaluation_requests.id — the open evaluation request."),
    ...commonDecisionFields,
    itemCount: z.int().nonnegative().describe("Requested candidates."),
    evaluatedCount: z
      .int()
      .nonnegative()
      .describe("Of those, how many the evaluator has saved an evaluation for on this request."),
  })
  .describe("An evaluate decision: an open evaluation request waiting on its evaluator.");
export type EmployerEvaluateDecision = z.infer<typeof employerEvaluateDecisionSchema>;

/**
 * One `matched` decision (ADR-0235 §5): a pair standing as a matched candidate on one of the
 * viewer's jobs — the candidate's match card the engine drew (origin `matched`), or a candidate who said
 * interested from search (origin `expressed_interest`) — addressed to the job's owners, the card the company
 * answers by making a proposal (via the picker) or passing. A READ-TIME DERIVED kind backed by the match seam's
 * company read (`matched-candidates.ts`), never a queue arm: `ref` is the standing `match_cards.id` on the
 * engine's origin and the winning `interested` row's `interests.id` on the search origin — the row's
 * identity on a page and the vanishing key. `waitingSince` is the draw's instant, or the interest's. The
 * card's door is the candidate detail page, never a seat under Decisions.
 */
export const employerMatchedDecisionSchema = z
  .strictObject({
    kind: z.literal("matched"),
    ref: z
      .uuid()
      .describe(
        "match_cards.id (the engine's origin) or interests.id (the search origin) — the standing row.",
      ),
    ...commonDecisionFields,
    identified: z
      .boolean()
      .describe(
        "true ⇔ subject.candidateName is the person's own name (an active full grant); false ⇔ it is the pseudonymous handle (ADR-0200).",
      ),
    origin: z
      .strictObject({
        kind: z
          .enum(["matched", "expressed_interest"])
          .describe(
            '"matched" means the engine paired the candidate and job. "expressed_interest" means the candidate expressed interest from search results.',
          ),
        at: z.date().describe("The draw's or exposure's instant, or the interest's."),
      })
      .describe("How the pair came into the company's view on this job (D-066's two chips)."),
    interestArrivedAt: z
      .date()
      .nullable()
      .describe(
        "For engine matches, when the candidate expressed interest, or null if they have not. For interest from search, this is null because origin.at records that time.",
      ),
    // unbounded-string: server-derived OUTPUT read from the interest row (the interest writer's own ceiling), never a caller input — no boundary ceiling to enforce (ADR-0153).
    note: writtenBy("candidate", z.string())
      .nullable()
      .describe(
        "The note the candidate sent with their standing interest, or null if they sent no note.",
      ),
    fit: matchFitByAxisSchema,
  })
  .describe(
    "A matched decision: a matched candidate on one of the viewer's jobs — propose or pass.",
  );
export type EmployerMatchedDecision = z.infer<typeof employerMatchedDecisionSchema>;

export const employerDecisionSchema = z
  .discriminatedUnion("kind", [
    employerScheduleDecisionSchema,
    employerReplyDecisionSchema,
    employerAdvanceDecisionSchema,
    employerEvaluateDecisionSchema,
    employerMatchedDecisionSchema,
  ])
  .describe("One decision waiting on the employer team, across the five kinds.");
export type EmployerDecision = z.infer<typeof employerDecisionSchema>;

/** One kind's bucket of the home view: the top entries plus the kind's total. */
const topBucket = <T extends z.ZodType>(schema: T) =>
  z.strictObject({
    entries: z.array(schema).describe("The kind's top entries (the queue's order for the kind)."),
    totalCount: z
      .int()
      .nonnegative()
      .describe('Kind total — "N more" = totalCount - entries.length. Display-only.'),
  });

/**
 * The home view (the twin of `candidateDecisionsTopSchema`): per kind, the top `perKind` entries
 * plus the kind's total, the ADR-0100 bounded-aggregate shape over the page arms' predicates (shared
 * fragments, so the counts and the tabs can never disagree). The four supplied arms read newest first;
 * `matched` reads in the match seam's order (the job's ranking, jobs alternated). A keyed record — the
 * canonical display order is `EMPLOYER_DECISION_KINDS`.
 */
export const employerDecisionsTopSchema = z
  .strictObject({
    schedule: topBucket(employerScheduleDecisionSchema),
    reply: topBucket(employerReplyDecisionSchema),
    advance: topBucket(employerAdvanceDecisionSchema),
    evaluate: topBucket(employerEvaluateDecisionSchema),
    matched: topBucket(employerMatchedDecisionSchema),
  })
  .describe(
    "Per-kind top entries + totals for the employer home's decisions section and the tabs' counts.",
  );
export type EmployerDecisionsTop = z.infer<typeof employerDecisionsTopSchema>;

/** One flat newest-first page of one person's turn (ADR-0100 paged shape). */
export const employerDecisionsPageSchema = z
  .strictObject({
    entries: z.array(employerDecisionSchema),
  })
  .describe("One newest-first page of the staff member's decision queue.");
export type EmployerDecisionsPage = z.infer<typeof employerDecisionsPageSchema>;

const commonDecidedFields = {
  decidedAt: z.date().describe("When the decision was made."),
  /**
   * The decider's display name at read time — null NEVER invents a name
   * because an erased person, a non-person principal, and a
   * sentinel axis all render null.
   */
  decidedByName: z
    .string()
    .nullable()
    .describe("The decider's display name; null when unresolvable (no invented names)."),
  /**
   * The agreement a record on the agreed terms was made on (ADR-0229). A record on a job's seat carries
   * null: the row shows the job's title and links nowhere. The capture tables hold that a row names
   * exactly one of the two seats.
   */
  agreementId: z
    .uuid()
    .nullable()
    .describe(
      "The agreed terms the record was made on (agreements.id) when the seat is the agreement's; null on a job seat (ADR-0229).",
    ),
  subject: employerDecisionSubjectSchema,
} as const;

/**
 * The organization shares this log. Decisions on agreed terms appear alongside
 * decisions on jobs (ADR-0229). For example, declining from the agreement chat
 * records a `candidacy_transitions` row with `agreement_id` and no job.
 * Replies and evaluations have their own records in messages and evaluations.
 */
export const employerDecidedRecordSchema = z
  .discriminatedUnion("recordType", [
    z.strictObject({
      recordType: z.literal("advance"),
      /** The append-only `candidacy_transitions` row. */
      ref: z.uuid(),
      ...commonDecidedFields,
      outcome: candidacyStateSchema.describe("The transition's to_state."),
    }),
    z.strictObject({
      recordType: z.literal("schedule"),
      /**
       * `confirmed`: the confirmed `interview_slots` row — it stays after a cancellation (a record is an
       * append, ADR-0138). `cancelled`: the same row's cancellation the company recorded, decidedAt its
       * `cancelled_at` — the pair shares `ref`, so a row key is `(ref, outcome)`. `reproposed` is one batch of
       * slots being reproposed — `ref` is the batch's min slot id (deterministic), decidedAt
       * its shared `cancelled_at`. Undo renders ONLY on `confirmed` while `slotStatus` is still `confirmed`
       * (cancel is a real compensating verb; a repropose has no faithful inverse — docs/decisions/0138
       * policy table).
       */
      ref: z.uuid(),
      ...commonDecidedFields,
      outcome: z.enum(["confirmed", "reproposed", "cancelled"]),
      /**
       * The slot's status NOW on the `confirmed` and `cancelled` legs — a confirmation whose slot was
       * since cancelled keeps its row and drops its undo hand. `null` on a `reproposed` batch.
       */
      slotStatus: interviewSlotStatusSchema
        .nullable()
        .describe("The slot's current status; null on a reproposed batch."),
      /**
       * The confirmed slot's start (`interview_slots.starts_at`) — the fact
       * a reader needs to judge "the interview has started"; the
       * judgement itself stays with the reader's clock, never on the wire.
       * `null` on a `reproposed` batch (no single start).
       */
      interviewStartsAt: z
        .date()
        .nullable()
        .describe(
          "The slot's start; null on a reproposed batch. A reader judges 'started' against its own clock.",
        ),
    }),
  ])
  .describe("One decision the team made, newest first across the record arms.");
export type EmployerDecidedRecord = z.infer<typeof employerDecidedRecordSchema>;

/**
 * Undo availability per decided-record arm — the employer half of the
 * docs/decisions/0138 policy table.
 * Only schedule is true, and only its `confirmed` outcome while the slot is
 * still confirmed carries the affordance (slot cancellation is the one
 * faithful inverse; a repropose cannot restore every prior slot response,
 * and a cancellation row is terminal). Pipeline
 * transitions have no single-actor inverse — their reversal posture is
 * compensation or prevention, never a toast undo. Compile-forced: a new
 * record arm cannot ship without classifying itself here.
 */
export const EMPLOYER_DECISION_UNDOABLE = {
  advance: false,
  schedule: true,
} as const satisfies Record<EmployerDecidedRecord["recordType"], boolean>;

/** One newest-first page of the organization's decision log (ADR-0100 paged shape). */
export const employerDecidedRecordsPageSchema = z
  .strictObject({
    entries: z.array(employerDecidedRecordSchema),
    total: z
      .int()
      .min(0)
      .describe(
        "Every record the viewer's log holds under the page's own predicates, the same at any limit.",
      ),
  })
  .describe("One newest-first page of the employer team's decided records.");
export type EmployerDecidedRecordsPage = z.infer<typeof employerDecidedRecordsPageSchema>;

/**
 * The CLOSED reasoned-decline vocabulary (ADR-0137): every reasoned employer
 * decline is one of exactly three reasons, each with its own release physics —
 * `company_unfit` suppresses the pair org-wide until an explicit release,
 * `requirements_unmet` suppresses the declined job until either side's
 * matching-relevant content changes, `timing_not_now` suppresses the declined
 * job until the chosen resume date. These three are what the decline form
 * offers and what a `declined` candidacy transition records.
 */
export const MATCH_DECLINE_REASON_KINDS = [
  "company_unfit",
  "requirements_unmet",
  "timing_not_now",
] as const;

/** One REASONED decline kind — the form's and the candidacy transition's vocabulary. */
export const matchDeclineReasonKindSchema = z
  .enum(MATCH_DECLINE_REASON_KINDS)
  .describe(
    'Reasoned decline kind: "company_unfit" (not a fit as a company — all jobs, cleared only by an explicit release), "requirements_unmet" (does not meet the requirements of this job — the declined job only, lapses when matching-relevant content changes), or "timing_not_now" (not the right timing now — the declined job only, until the chosen resume date).',
  );
export type MatchDeclineReasonKind = z.infer<typeof matchDeclineReasonKindSchema>;

/**
 * The CLOSED decline vocabulary (ADR-0137): the three reasoned kinds plus
 * `match_passed` — the company's reason-less pass on a matched candidate
 * (ADR-0235 §5), recorded on the job seat from the matched-candidate
 * card, the job room's band and the MCP `pass_matched_candidate` verb. It
 * suppresses the declined job only, never lapses on content change, and
 * clears only by an explicit release from the candidate detail page (or a
 * later reasoned decline superseding it on the same seat). Employer-side
 * only: this vocabulary never appears in a candidate-facing wire contract or
 * an MCP tool contract (the decline is invisible to candidates — structural
 * non-disclosure, pinned by sweep). A fifth kind is a revision of ADR-0137,
 * not a flag.
 */
export const MATCH_DECLINE_KINDS = [...MATCH_DECLINE_REASON_KINDS, "match_passed"] as const;

/** One employer decline kind — the single TypeScript-side definition (the stored `match_declines.kind`). */
export const matchDeclineKindSchema = z
  .enum(MATCH_DECLINE_KINDS)
  .describe(
    'Decline kind: "company_unfit" (not a fit as a company — all jobs, cleared only by an explicit release), "requirements_unmet" (does not meet the requirements of this job — the declined job only, lapses when matching-relevant content changes), "timing_not_now" (not the right timing now — the declined job only, until the chosen resume date), or "match_passed" (the company passed on the matched candidate for this job — no reason, the declined job only, until the candidate detail page releases it).',
  );
export type MatchDeclineKind = z.infer<typeof matchDeclineKindSchema>;

/**
 * Why a `requirements_unmet` decline lapsed: which side's matching-relevant
 * content changed. Stamped by the write-time projection comparison at the two
 * content chokes — never a timer, never a serve-time diff (ADR-0137).
 */
export const MATCH_DECLINE_LAPSE_CAUSES = ["profile_changed", "job_changed"] as const;

/** One decline lapse cause — the single TypeScript-side definition. */
export const matchDeclineLapseCauseSchema = z
  .enum(MATCH_DECLINE_LAPSE_CAUSES)
  .describe(
    'Lapse cause: "profile_changed" (matching-relevant content changed on the candidate side) or "job_changed" (the job requirements or offered terms changed).',
  );
export type MatchDeclineLapseCause = z.infer<typeof matchDeclineLapseCauseSchema>;

/** Free-text rationale ceiling — engineering bound, never surfaced as a "limit" in UI copy. */
export const MATCH_DECLINE_NOTE_MAX_LENGTH = 500;
