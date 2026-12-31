import { isoDatetimeSchema } from "./iso-datetime";
import { z } from "zod";
import { writtenBy } from "./text-author";
import { agreementOriginSchema } from "./agreement";
import {
  candidateSuggestionSchema,
  SUGGESTION_SOURCE_REF_MAX_LENGTH,
  suggestionDismissalKindSchema,
  suggestionRuleKeySchema,
} from "./candidate-suggestion";
import type { DelegationVerb } from "./delegation";
import { hasExactlyOneSeat, SEAT_MESSAGE } from "./engagement";
import { interviewSlotResponseSchema, interviewSlotStatusSchema } from "./interview-slot";
import { JOB_FRAME_AXES } from "./job-assessment";
import { MATCH_FIT_VALUES } from "./job-comparison";
import { jobFactsSchema } from "./job-facts";
import {
  MATERIAL_REQUEST_KINDS,
  MATERIAL_REQUEST_NOTE_MAX_LENGTH,
  materialRequestOriginSchema,
} from "./material-request";
import { STRING_MEDIUM_MAX_LENGTH } from "./string-limits";

/**
 * The queue shows what awaits the candidate's answer (`docs/product-canon.md` §5).
 * The candidate can answer proposals, proposed interview times and requests for
 * materials or profile facts.
 *
 * Derive the queue on read. A separate table would duplicate the state of
 * each request (ADR-0080). Answers use the existing actions for interview
 * slots, interest, materials and the choice to continue after an interview.
 * The coordinator can also ask about search criteria and missing facts.
 *
 * `@matchwire/db` parses each returned row in `candidate-decisions.ts`
 * (ADR-0100). The UI labels {@link CANDIDATE_DECISION_KINDS}.
 */

/**
 * Keep stored values and their positions stable when adding kinds. The UI defines display
 * order separately.
 */
export const CANDIDATE_DECISION_KINDS = [
  "proposal",
  "agreement",
  "slot",
  "continue",
  "material",
  "frame",
  "fact",
  "match",
] as const;

/** `kind` of one queued decision — the single TypeScript-side definition. */
export const candidateDecisionKindSchema = z
  .enum(CANDIDATE_DECISION_KINDS)
  .describe(
    'A "proposal" covers terms independent of any job posting, with one item per company. ' +
      'A "match" covers a job, including one the company proposed. The candidate answers interested or pass for either kind. ' +
      'An "agreement" asks the candidate to proceed or decline for each agreement the company recorded independently of a job posting. ' +
      '"slot" asks the candidate to respond to proposed interview slots. "continue" asks whether to continue or withdraw after an interview. ' +
      '"material" asks for materials or personal information. "frame" flags a search criterion that hides nearby jobs. ' +
      '"fact" identifies a profile fact the candidate can add in response to a job posting.',
  );
export type CandidateDecisionKind = z.infer<typeof candidateDecisionKindSchema>;

/**
 * Who is waiting — the counterpart company + job, resolved at read time through the ids that the row holds. The read
 * writes no `disclosure_events` row, because that table holds disclosures of materials only (ADR-0159).
 */
export const candidateDecisionSubjectSchema = z
  .strictObject({
    companyName: writtenBy("company", z.string()).describe(
      "The company's name at read time, or an empty string when there is no counterpart.",
    ),
    jobTitle: writtenBy("company", z.string())
      .nullable()
      .describe("Job title at read time; null when the job row is gone (capture-outlives-job)."),
  })
  .describe("The decision's counterpart: company name + job title, resolved at read time.");
export type CandidateDecisionSubject = z.infer<typeof candidateDecisionSubjectSchema>;

const commonDecisionFields = {
  /**
   * When the decision ARRIVED — an immutable value (a mutable latest-activity key would move
   * page boundaries). Oldest first means longest-waiting first.
   */
  waitingSince: z.date().describe("When the decision arrived (immutable — the queue sorts on it)."),
  subject: candidateDecisionSubjectSchema,
} as const;

/**
 * One `slot` decision: choose among a candidacy's unresponded proposed
 * slots. The decision UNIT is the candidacy (`candidacies.id`, the selection
 * record the company's first proposal opened): one decision lists its
 * candidate slots — never one decision per slot row — matching
 * `countCandidaciesAwaitingSlotResponse`'s granularity.
 */
export const candidateSlotDecisionSchema = z
  .strictObject({
    kind: z.literal("slot"),
    ref: z
      .uuid()
      .describe(
        "The decision unit: the candidacies.id the slots hang off — choose among ITS slots.",
      ),
    ...commonDecisionFields,
    /**
     * The seat's agreed terms (ADR-0229) when the slots refer to them rather
     * than to a job; null on a job seat. With `subject.jobTitle` null on both
     * a gone job and an agreement seat, this is what tells the two apart.
     */
    agreementId: z
      .uuid()
      .nullable()
      .describe(
        "The agreement ID (agreements.id) when the interview slots refer to agreed terms. This field is null when they refer to a job.",
      ),
    slots: z
      .array(
        z.strictObject({
          slotId: z.uuid().describe("interview_slots.id — respond_to_interview_slot's target."),
          startsAt: z.date(),
          endsAt: z.date().nullable(),
        }),
      )
      .min(1)
      .describe("The parent's unresponded proposed slots, starts_at ascending."),
  })
  .describe("A proposed-slot decision: one scheduling parent with unresponded proposed slots.");
export type CandidateSlotDecision = z.infer<typeof candidateSlotDecisionSchema>;

/**
 * One `continue` decision: the person's own `interviewing`
 * candidacy whose confirmed slot IS a completed interview (the shared
 * INTERVIEW_DONE predicate) with no candidate verdict recorded yet. The
 * decision UNIT is the candidacy (the slot decision's granularity); the
 * latest-completed-slot rule (starts_at DESC) makes `slotId` — the
 * `recordCandidateInterviewVerdict` target — well-defined even when several
 * confirmed slots exist. `waitingSince` is
 * the slot's `starts_at`: the moment the interview completed and the decision
 * arrived (immutable, so the order stays stable).
 */
export const candidateContinueDecisionSchema = z
  .strictObject({
    kind: z.literal("continue"),
    ref: z.uuid().describe("candidacies.id — the decision unit (the pair anchors on ITS slot)."),
    ...commonDecisionFields,
    jobId: z
      .uuid()
      .nullable()
      .describe(
        "The candidacy's job (requisitions.job_id), for the detail door; null when the seat is the agreed terms.",
      ),
    /**
     * The seat's agreed terms (ADR-0229) when the interview referred to them
     * rather than to a job — exactly one of `jobId` / `agreementId` is set;
     * with `subject.jobTitle` null on both a gone job and an agreement seat,
     * this is what tells the two apart.
     */
    agreementId: z
      .uuid()
      .nullable()
      .describe(
        "agreements.id when the interview referred to the agreed terms instead of a job; null on a job seat.",
      ),
    /** The agreement's chat — the agreement seat's door; null on a job seat (its door is the job's engagement). */
    threadId: z
      .uuid()
      .nullable()
      .describe(
        "The agreed terms' conversation (→ /conversations/:conversationId); null on a job seat.",
      ),
    slotId: z
      .uuid()
      .describe("The completed confirmed slot (interview_slots.id) — the verdict verb's target."),
  })
  .refine(hasExactlyOneSeat, { message: SEAT_MESSAGE })
  .describe("A continue decision: a completed interview awaiting the person's intent.");
export type CandidateContinueDecision = z.infer<typeof candidateContinueDecisionSchema>;

/**
 * One `material` decision: an open material request awaiting the person's
 * answer (ADR-0163) — only asks BEYOND the person's delegation boundary ever
 * reach this queue (within-default asks are windless by construction).
 * Answering goes through `fulfillMaterialRequestByGrant` /
 * `declineMaterialRequest`; sharing is not undoable (the `company_granted`
 * event lands immediately — taking it back is the shelf's withdraw verb, a
 * different surface).
 */
export const candidateMaterialDecisionSchema = z
  .strictObject({
    kind: z.literal("material"),
    /** The open request (`material_requests.id`) — the answer verbs' target. */
    ref: z.uuid().describe("material_requests.id — the open request awaiting the answer."),
    ...commonDecisionFields,
    jobId: z
      .uuid()
      .nullable()
      .describe(
        "The request's job (material_requests.job_id); null when the ask was filed on the agreed terms.",
      ),
    /**
     * The seat's agreed terms (ADR-0229) when the ask was filed on them —
     * the offer's name ask on an agreement seat — rather than on a
     * job; exactly one of `jobId` / `agreementId` is set.
     */
    agreementId: z
      .uuid()
      .nullable()
      .describe(
        "agreements.id when the ask was filed on the agreed terms instead of a job (material_requests.agreement_id); null on a job seat.",
      ),
    materialKind: z
      .enum(MATERIAL_REQUEST_KINDS)
      .describe(
        'The type of material or personal information the company requests. For example, "identity" means the candidate\'s name.',
      ),
    detail: writtenBy("company", z.string().max(STRING_MEDIUM_MAX_LENGTH))
      .nullable()
      .describe('Free text naming the ask; present exactly for kind "other".'),
    origin: materialRequestOriginSchema,
    note: writtenBy("company", z.string().max(MATERIAL_REQUEST_NOTE_MAX_LENGTH))
      .nullable()
      .describe("The requester's word to the candidate — adhoc rows only."),
  })
  .refine(hasExactlyOneSeat, { message: SEAT_MESSAGE })
  .describe("A material decision: an open material request awaiting the person's answer.");
export type CandidateMaterialDecision = z.infer<typeof candidateMaterialDecisionSchema>;

/**
 * One `frame` decision: the person's own search frame is hiding
 * nearby jobs — a READ-TIME DERIVED consultation card, never a stored row.
 * The decision unit is the blocking AXIS: among the person's stored forward
 * ranking's nearby jobs, relaxing exactly this one axis would admit
 * `admittedCount` of them. No counterpart company exists
 * (`subject` carries the empty-name shape); `waitingSince` is the ranking
 * snapshot's computation time. Deciding is answering the suggestion — take
 * an exit or dismiss (`frame_consultation_dismissals` anchors the cooldown)
 * — never a queue verb, so no `decidedRecordSchema` arm exists. No undo: the
 * card returns by itself once the cooldown passes.
 */
export const candidateFrameDecisionSchema = z
  .strictObject({
    kind: z.literal("frame"),
    /** The blocking frame axis — the decision unit (seat URL `/decisions/frame/<axis>`). */
    ref: z
      .enum(JOB_FRAME_AXES)
      .describe("The frame axis whose relaxation would admit the nearby jobs."),
    ...commonDecisionFields,
    admittedCount: z
      .int()
      .positive()
      .describe(
        "How many nearby jobs (content-similar, exactly this one axis outside) a relaxation " +
          "of this axis alone would admit.",
      ),
  })
  .describe("A frame decision: one search-frame axis is hiding nearby jobs.");
export type CandidateFrameDecision = z.infer<typeof candidateFrameDecisionSchema>;

/**
 * One `fact` decision: a fact of the person's own profile that a
 * posting asked for, or a company asked for in a chat — the suggestion
 * engine's one card per fact
 * (`candidateSuggestionSchema`), lifted into the queue as the second
 * READ-TIME DERIVED kind after `frame`. The decision unit is the fact itself:
 * `ref` IS the suggestion's `sourceRef` (the section id or
 * `proficiency:<skill>`), so the seat URL is `/decisions/fact/<ref>` with
 * the ref URL-encoded. Like `frame`, no counterpart company exists (`subject`
 * carries the empty-name shape — the postings or chats that asked are the
 * card's source, not its addressee). `waitingSince` is the fact's newest
 * source (`suggestion.sourceEvent.occurredAt`: the newest recording, or the
 * newest asking message) — the one date the card shows. Deciding is answering the suggestion (write the fact, or record
 * none / later through `dismissSuggestion`) — never a queue verb. No undo: a
 * later answer replaces it, and `later` returns by itself.
 */
export const candidateFactDecisionSchema = z
  .strictObject({
    kind: z.literal("fact"),
    ref: z
      .string()
      .min(1)
      .max(SUGGESTION_SOURCE_REF_MAX_LENGTH)
      .describe("The fact's identifier (the suggestion's sourceRef) — the seat page's target."),
    ...commonDecisionFields,
    suggestion: candidateSuggestionSchema.describe(
      "The standing suggestion this decision lifts: the fact, its target section, and its source event.",
    ),
  })
  .refine((decision) => decision.ref === decision.suggestion.sourceRef, {
    message: "ref is the suggestion's sourceRef",
  })
  .refine(
    (decision) =>
      decision.waitingSince.getTime() === decision.suggestion.sourceEvent.occurredAt.getTime(),
    { message: "waitingSince is the fact's newest recording" },
  )
  .describe("A fact decision: one profile fact a posting asked for, waiting on the person.");
export type CandidateFactDecision = z.infer<typeof candidateFactDecisionSchema>;

/** Where a match card comes from: the person's round, or a company's proposal outside it. */
export const MATCH_CARD_ORIGINS = ["round", "proposal"] as const;
export type MatchCardOrigin = (typeof MATCH_CARD_ORIGINS)[number];

/** The match card's four-axis fit (`judgeMatchFit`): `fit`, `near`, `out`, or `none` for an axis with no chip. */
export const matchFitByAxisSchema = z
  .strictObject({
    salary: z.enum(MATCH_FIT_VALUES),
    workstyle: z.enum(MATCH_FIT_VALUES),
    occupation: z.enum(MATCH_FIT_VALUES),
    location: z.enum(MATCH_FIT_VALUES),
  })
  .describe(
    "Per-axis fit of the posting's registered conditions against the person's desires: fit (meets the preference), near (close), out (outside the preference), none (no chip — undisclosed or incomparable).",
  );

/**
 * One `match` decision (ADR-0235): a public job standing as a card
 * for the person — the third READ-TIME DERIVED kind (never a queue arm), from
 * one of two origins. `round`: a job whose registered conditions fit the
 * person's, backed by the `match_cards` row the draw wrote; `waitingSince`
 * is the draw's instant, and `round` and `position` order the cards inside a
 * round. `proposal`: a job the company proposed to the person that holds no
 * standing round card — derived from the open `offered` row, never written
 * to `match_cards`, outside the round's twenty; `waitingSince` is the
 * proposal's instant and `round` / `position` are null. Either origin
 * carries `proposal` while the company's proposal on the job is open: the
 * person's interest then completes mutual interest on the spot. The decision
 * unit is the job: `ref` IS `jobId`, and the card's door is the job page
 * (`/search/<jobId>`), never a seat under Decisions. The card carries the job's
 * facts fragment (the condition line), the four-axis fit, matchwire's draft
 * of the note to the company and the person's private star; the
 * hands — interest with a note, pass — write through `recordInterest` and
 * `answerMatchCard`, and the card settles through the pair's one state.
 */
export const candidateMatchDecisionSchema = z
  .strictObject({
    kind: z.literal("match"),
    ref: z.uuid().describe("jobs.id — the matched job; the card's page is the job page."),
    ...commonDecisionFields,
    jobId: z.uuid().describe("The matched job (jobs.id) — the same value as ref."),
    organizationId: z.uuid().describe("The job's company (organizations.id)."),
    origin: z
      .enum(MATCH_CARD_ORIGINS)
      .describe(
        "Where the card comes from: round (drawn into the person's round of twenty) or proposal (the company proposed the job; outside the round).",
      ),
    proposal: z
      .strictObject({
        offeredAt: z.date().describe("When the company's open proposal on this job was made."),
      })
      .nullable()
      .describe(
        "The company's OPEN proposal on this job; null when none stands. Always present on a proposal-origin card.",
      ),
    round: z
      .int()
      .positive()
      .nullable()
      .describe("The person's draw the card belongs to (1-based); null on a proposal-origin card."),
    position: z
      .int()
      .nonnegative()
      .nullable()
      .describe("The card's place inside its round (0-based); null on a proposal-origin card."),
    cardId: z
      .uuid()
      .describe(
        "Use match_cards.id to identify a card in a round. Undoing a decision reopens the card with a new ID for the same job. " +
          "For a card that originated from a proposal, use the ID of the open `offered` row in interests.",
      ),
    facts: jobFactsSchema.describe("Job details for this decision."),
    fit: matchFitByAxisSchema,
    // unbounded-string: server-derived OUTPUT read from the card row (the draft writer's own ceiling), never a caller input — no boundary ceiling to enforce (ADR-0153).
    draft: writtenBy("either", z.string())
      .nullable()
      .describe(
        "The note to the company starts with matchwire's draft. If matchwire has yet to prepare a draft, this field is null and the input opens empty.",
      ),
    saved: z
      .boolean()
      .describe(
        "The person's private star on the job (the latest weak verb is saved) — never shown to the company.",
      ),
  })
  .refine((decision) => decision.ref === decision.jobId, { message: "ref is the job" })
  .refine(
    (decision) =>
      decision.origin === "round"
        ? decision.round !== null && decision.position !== null
        : decision.round === null && decision.position === null && decision.proposal !== null,
    { message: "a round card holds its place; a proposal card holds its proposal and no place" },
  )
  .describe(
    "A match decision: a public job standing as a card for the person — drawn into the round, or proposed by the company.",
  );
export type CandidateMatchDecision = z.infer<typeof candidateMatchDecisionSchema>;

/**
 * The line the match tab prints once: how the previous round
 * closed and what the read that closed it put out — `null` on every read
 * that found cards standing.
 */
export const candidateMatchRoundNoteSchema = z
  .strictObject({
    answered: z.int().nonnegative().describe("Cards of the closed round the person answered."),
    drawn: z
      .int()
      .nonnegative()
      .describe("Cards the closing read put out; 0 when the reserve was empty."),
  })
  .describe("How the previous match round closed — the tab's one line.");
export type CandidateMatchRoundNote = z.infer<typeof candidateMatchRoundNoteSchema>;

/**
 * The terms row of a company's proposal item (the jobless proposal, product
 * canon §3 4.): the company proposed terms independent of any job posting —
 * a proposal-born `agreements` record awaiting the person's interested or
 * pass. Carries NOTHING of the terms (they are talked about in the chat);
 * an interested answer establishes mutual interest that holds no job and
 * opens the pair's chat with the agreed terms as its topic from the start.
 */
export const candidateProposalTermsSchema = z
  .strictObject({
    agreementId: z.uuid().describe("Agreement ID for answering this proposal."),
    offeredAt: z.date().describe("When the terms were proposed (the record's recorded_at)."),
    answer: z
      .strictObject({
        kind: z
          .enum(["interested", "passed"])
          .describe(
            'The candidate\'s answer: "interested" (mutual interest that holds no job) or "passed".',
          ),
        at: z.date().describe("When the answer was given."),
        threadId: z
          .uuid()
          .nullable()
          .describe(
            "The pair's chat after an interested answer — opened with the agreed terms as its " +
              "topic from the start, or re-topiced to them; null on a pass.",
          ),
      })
      .nullable()
      .describe("The candidate's answer, null while the proposal is open."),
  })
  .describe(
    "The terms row of a company's proposal: terms independent of any job posting, awaiting or given an answer. Carries no terms.",
  );
export type CandidateProposalTerms = z.infer<typeof candidateProposalTermsSchema>;

/**
 * One `proposal` decision: a COMPANY's standing proposal of terms
 * independent of any job posting, one item per company (product canon §3
 * 4.). The decision unit is the organization (`ref` = organizations.id); the
 * item IS its terms row, and the person answers it with interested
 * or pass (`answerProposal`). A proposal on a job is never this kind — it
 * reaches the person as that pair's `match` decision. A pass adds nothing to
 * history and the company may propose again; the item sits in the queue
 * while the terms row is open. `waitingSince` is the open row's instant.
 */
export const candidateProposalDecisionSchema = z
  .strictObject({
    kind: z.literal("proposal"),
    /** The proposing organization — the decision unit (seat URL `/decisions/proposal/<orgId>`). */
    ref: z.uuid().describe("organizations.id — the company whose proposal awaits an answer."),
    ...commonDecisionFields,
    terms: candidateProposalTermsSchema.describe(
      "The terms row — the company's proposal of terms independent of any job posting.",
    ),
  })
  .describe(
    "A proposal decision: one company's proposal of terms independent of any job posting, awaiting an answer.",
  );
export type CandidateProposalDecision = z.infer<typeof candidateProposalDecisionSchema>;

/** Mirror of {@link candidateProposalTermsSchema} at the MCP boundary (ISO dates). */
export const candidateProposalTermsOutputSchema = candidateProposalTermsSchema
  .omit({ offeredAt: true, answer: true })
  .extend({
    offeredAt: isoDatetimeSchema().describe("When the terms were proposed (ISO 8601, UTC)."),
    answer: z
      .strictObject({
        kind: z.enum(["interested", "passed"]),
        at: isoDatetimeSchema().describe("When the answer was given (ISO 8601, UTC)."),
        threadId: z
          .uuid()
          .nullable()
          .describe(
            "Chat ID after an Interested response opens the agreed terms in chat, otherwise null.",
          ),
      })
      .nullable()
      .describe("The candidate's answer, null while the proposal is open."),
  })
  .describe("The terms row of a company's proposal, at the MCP boundary. Carries no terms.");

/** Mirror of `@matchwire/db`'s `CandidateProposalDetail` (one company's proposal) with ISO dates. */
export const candidateProposalOutputSchema = z
  .strictObject({
    companyName: writtenBy("company", z.string().max(STRING_MEDIUM_MAX_LENGTH)).describe(
      "The proposing organization's name.",
    ),
    open: z.boolean().describe("True while this proposal awaits an answer in Decisions."),
    waitingSince: isoDatetimeSchema()
      .nullable()
      .describe("When the company proposed terms (ISO 8601, UTC), null after an answer."),
    terms: candidateProposalTermsOutputSchema.describe(
      "The company's proposal of terms independent of a job posting. Answer using its agreementId.",
    ),
  })
  .describe("One company's proposal as the person reads it — open or answered.");
export type CandidateProposalOutput = z.infer<typeof candidateProposalOutputSchema>;

/**
 * One `agreement` decision (ADR-0229): a COMPANY recorded, in the
 * pair's chat, that terms were agreed independently of any job posting
 * (product canon §3 6.). The decision unit is the agreement record (`ref` =
 * agreements.id, one item per record); the person answers "proceed with this
 * agreement" or declines (`answerAgreement`). The item carries NOTHING of the
 * terms — matchwire does not read the discussion — only who recorded it,
 * when, and the door to the chat where the terms live. `waitingSince` is the
 * record's instant.
 */
export const candidateAgreementDecisionSchema = z
  .strictObject({
    kind: z.literal("agreement"),
    /** The agreement record — the decision unit (seat URL `/decisions/agreement/<agreementId>`). */
    ref: z.uuid().describe("agreements.id — the company's record awaiting the person's answer."),
    ...commonDecisionFields,
    /** The pair's chat the terms were agreed in — the card's door (`/conversations/<threadId>`). */
    threadId: z.uuid().describe("ID of the chat where the company recorded the agreement."),
  })
  .describe(
    "An agreement decision: a company's record of terms agreed independently of any job posting, awaiting proceed or decline. Carries no terms.",
  );
export type CandidateAgreementDecision = z.infer<typeof candidateAgreementDecisionSchema>;

/** Mirror of `@matchwire/db`'s `CandidateAgreementDetail` (one agreement record) with ISO dates. */
export const candidateAgreementOutputSchema = z
  .strictObject({
    agreementId: z.uuid().describe("ID of this agreement on terms independent of a job."),
    companyName: writtenBy("company", z.string().max(STRING_MEDIUM_MAX_LENGTH)).describe(
      "The organization that recorded the agreement.",
    ),
    threadId: z.uuid().describe("ID of the chat where the company recorded the agreement."),
    recordedAt: isoDatetimeSchema().describe("When the company recorded it (ISO 8601, UTC)."),
    answered: z
      .boolean()
      .describe("true once the person answered; false while the item sits in Decisions."),
    answer: z
      .enum(["proceed", "decline"])
      .nullable()
      .describe(
        'The person\'s answer: "proceed" (the chat\'s topic became the agreed terms) or "decline"; null while open.',
      ),
    answeredAt: isoDatetimeSchema()
      .nullable()
      .describe("When the person answered (ISO 8601, UTC); null while open."),
  })
  .describe(
    "One agreement record as the person reads it — open or answered. Nothing of the terms is recorded.",
  );
export type CandidateAgreementOutput = z.infer<typeof candidateAgreementOutputSchema>;

export const candidateDecisionSchema = z
  .discriminatedUnion("kind", [
    candidateProposalDecisionSchema,
    candidateAgreementDecisionSchema,
    candidateSlotDecisionSchema,
    candidateContinueDecisionSchema,
    candidateMaterialDecisionSchema,
    candidateFrameDecisionSchema,
    candidateFactDecisionSchema,
    candidateMatchDecisionSchema,
  ])
  .describe("One decision waiting on the candidate, across the eight kinds.");
export type CandidateDecision = z.infer<typeof candidateDecisionSchema>;

/** One flat oldest-first page of the queue (ADR-0100 paged shape). */
export const candidateDecisionsPageSchema = z
  .strictObject({
    entries: z.array(candidateDecisionSchema),
  })
  .describe("One oldest-first page of the candidate's decision queue.");
export type CandidateDecisionsPage = z.infer<typeof candidateDecisionsPageSchema>;

const topBucket = <Entry extends z.ZodType>(entry: Entry) =>
  z.strictObject({
    entries: z.array(entry).describe("Oldest first, at most perKind."),
    totalCount: z
      .int()
      .nonnegative()
      .describe('Kind total — "N more" = totalCount - entries.length. Display-only.'),
  });

/**
 * The home view: per kind, the oldest `perKind` entries plus the
 * kind's total (the ADR-0100 bounded-aggregate shape, same predicates as the
 * page arms). A keyed record — canonical display order is the UI's.
 */
export const candidateDecisionsTopSchema = z
  .strictObject({
    proposal: topBucket(candidateProposalDecisionSchema),
    agreement: topBucket(candidateAgreementDecisionSchema),
    slot: topBucket(candidateSlotDecisionSchema),
    continue: topBucket(candidateContinueDecisionSchema),
    material: topBucket(candidateMaterialDecisionSchema),
    frame: topBucket(candidateFrameDecisionSchema),
    fact: topBucket(candidateFactDecisionSchema),
    match: topBucket(candidateMatchDecisionSchema),
  })
  .describe("Per-kind oldest top entries + totals for the home's decisions section.");
export type CandidateDecisionsTop = z.infer<typeof candidateDecisionsTopSchema>;

/**
 * Which standing-delegation verb, if any, can carry each decision kind — the patrol
 * digest's ONE mapping between "waiting on the person" and "a connected subject may act". A non-null
 * verb says an open item of this kind sits inside a delegation's reach; `null` says the kind is the
 * person's own call on the matchwire screens. The `satisfies` closes the table over
 * {@link CANDIDATE_DECISION_KINDS}: adding a new kind
 * refuses to compile until its row lands here — this table is the transfer point onto the patrol.
 */
export const CANDIDATE_DECISION_KIND_DELEGABLE_VERB = {
  // Answering a company's proposal is the person's own call (product canon
  // §2 — the person responds to each proposed job in Decisions).
  proposal: null,
  // Answering an agreement is the person's own call too (the same §2 seat;
  // the answering TOOL is `answer_agreement`, which is not a standing
  // delegation — the only delegation verb is `slots`).
  agreement: null,
  slot: "slots",
  // The person's own choices: continuing after an interview and sharing
  // materials are decisions about the person's own path and exposure, never
  // a delegable move (`docs/product-canon.md` §5).
  continue: null,
  material: null,
  // Revisiting the person's own search frame is the person's own decision — a delegation that
  // could widen the frame would move the
  // boundary the person set for the agent.
  frame: null,
  // What to write into one's own profile is the person's own decision — the connected AI writes
  // it AS the person, never under a
  // standing delegation.
  fact: null,
  // Answering a match is the person's own call (product canon §2):
  // the connected AI answers AS the person through express_interest.
  match: null,
} as const satisfies Record<CandidateDecisionKind, DelegationVerb | null>;

/**
 * One decision log row: something the person themselves decided — a slot response (slot), the cancellation of
 * a confirmed interview (interview), a person-side strong interest verb (interest: interested or withdrawn,
 * wherever expressed), terms agreed independently of any job that they said yes to, recorded in the chat or
 * proposed by the company (agreement), the person's own withdrawal from a selection, wherever they made it
 * and also before an interview was proposed (continue), a profile fact request's answer (fact: written, none
 * or later) — or a company's move that the log keeps beside them: its first interview proposal, which starts
 * the selection (apply), and its proposal that completed an interest of theirs (mutual). An `apply` row of
 * the retired application path is the person's own application.
 * `recordType` names what was decided, not the card it was decided on: interested on a `match` card is an
 * `interest` row, and interested on a `proposal` card is an `agreement` row. An arm carries `outcome` only
 * when its verb has more than one value.
 */
export const decidedRecordSchema = z
  .discriminatedUnion("recordType", [
    z.strictObject({
      recordType: z.literal("slot"),
      /** The responded slot (`interview_slots.id`) — the undo re-response target. */
      ref: z.uuid(),
      decidedAt: z.date(),
      subject: candidateDecisionSubjectSchema,
      outcome: interviewSlotResponseSchema,
      /**
       * The slot's status NOW (D-139): the row's hand follows it —
       * a proposed slot re-answers, a confirmed one before its start is
       * cancelled by the person's own cancel verb, a started one changes no
       * more, a cancelled one keeps the line as the fact it was.
       */
      slotStatus: interviewSlotStatusSchema.describe(
        "The slot's current status — the row's hand follows it, never the response alone.",
      ),
      /**
       * The slot's start (`interview_slots.starts_at`): the fact a reader needs
       * to judge "the interview has started" (the company's schedule arm's
       * twin); the judgement stays with the reader's clock, never on the wire.
       */
      interviewStartsAt: z
        .date()
        .describe("The slot's start. A reader judges 'started' against its own clock."),
    }),
    z.strictObject({
      /**
       * The person's own cancellation of a confirmed interview (D-139, product canon §3 8):
       * the same `interview_slots` row as the
       * confirmation's slot line, so the pair shares `ref` and a row key is
       * `(ref, recordType)`; `decidedAt` is the row's `cancelled_at`. The
       * company's cancellation is the counterpart's fact and never lists
       * here (the room's stream and the notification say it).
       */
      recordType: z.literal("interview"),
      ref: z.uuid(),
      decidedAt: z.date(),
      subject: candidateDecisionSubjectSchema,
      /** The cancelled interview's start — the line names the slot by it. */
      interviewStartsAt: z.date(),
    }),
    z.strictObject({
      recordType: z.literal("interest"),
      /** The `interests` row (append-only — a later verb appends a NEW record). */
      ref: z.uuid(),
      /**
       * What the person's verb answered: a company's proposal (an `offered`
       * stood on the pair when the person said interested — the log's
       * sentence names the job), or nothing of the company's
       * (`conversation` — the historical spelling of "the person's own move").
       */
      via: z.enum(["conversation", "proposal"]),
      decidedAt: z.date(),
      subject: candidateDecisionSubjectSchema,
      jobId: z.uuid(),
      outcome: z
        .enum(["interested", "withdrawn"])
        .describe("The person-side strong verb: interested or withdrawn."),
    }),
    z.strictObject({
      recordType: z.literal("agreement"),
      /** The agreement record (`agreements.id`) the person answered "proceed" to. */
      ref: z.uuid(),
      /**
       * Where the record came from: `chat` (the company recorded it in the
       * pair's chat) or `proposal` (the company proposed terms independent
       * of any job posting and the person said interested). The
       * log's sentence names which; both keep the one fact.
       */
      via: agreementOriginSchema,
      decidedAt: z.date(),
      /** The company; `jobTitle` is null — the agreement belongs to no job. */
      subject: candidateDecisionSubjectSchema,
    }),
    z.strictObject({
      recordType: z.literal("apply"),
      /** The selection's record (`candidacies.id`), terminal states included; one opened only to be ended has no `apply` row. */
      ref: z.uuid(),
      decidedAt: z.date(),
      subject: candidateDecisionSubjectSchema,
    }),
    z.strictObject({
      recordType: z.literal("continue"),
      /**
       * The `candidacy_transitions` row the person's own withdrawal wrote
       * (`to_state = withdrawn`, actor = the person) — append-only, so the
       * line survives every later read. A withdrawal a staff member recorded
       * on the person's behalf carries another actor and emits no row: this
       * log is what the person themselves decided. The after-interview
       * action to continue changes no state and writes no transition, so it has no line.
       */
      ref: z.uuid(),
      decidedAt: z.date(),
      subject: candidateDecisionSubjectSchema,
    }),
    z.strictObject({
      recordType: z.literal("mutual"),
      /**
       * The `match_outcomes` row (`mutual_interest`) a COMPANY's proposal
       * completed on a pair the person had already said interested to: the person's earlier
       * row already records their interest, so
       * a separate line names the company that reciprocated. When
       * the person's interested came second, their `interest` row carries the
       * sentence and no `mutual` row is emitted.
       */
      ref: z.uuid(),
      decidedAt: z.date(),
      subject: candidateDecisionSubjectSchema,
    }),
    z.strictObject({
      recordType: z.literal("fact"),
      /** The answer row (`suggestion_dismissals.id`). */
      ref: z.uuid(),
      decidedAt: z.date(),
      /** No counterpart: the empty-name subject (the fact decision's own). */
      subject: candidateDecisionSubjectSchema,
      /** Which fact the request asked for — the log's sentence names the fact by it. */
      ruleKey: suggestionRuleKeySchema,
      /** The fact's identifier (the suggestion's sourceRef) — a proficiency fact's name segment names the skill. */
      sourceRef: z.string().min(1).max(SUGGESTION_SOURCE_REF_MAX_LENGTH),
      /** written = the fact was written (the coordinator's record); none / later = the person's answers. */
      outcome: suggestionDismissalKindSchema,
    }),
  ])
  .describe(
    "One entry in the candidate's history, such as their cancellation of a confirmed interview or a company proposal that completes mutual interest.",
  );
export type DecidedRecord = z.infer<typeof decidedRecordSchema>;

/** One newest-first page of the decision log (ADR-0100 paged shape). */
export const decidedRecordsPageSchema = z
  .strictObject({
    entries: z.array(decidedRecordSchema),
    total: z
      .int()
      .min(0)
      .describe(
        "Every record of the person across the page's eight arms, counted in the page's own " +
          "transaction and independent of the limit — the numbered pager sizes itself from it.",
      ),
  })
  .describe(
    "One newest-first page of the candidate's decided records, with the whole log's total.",
  );
export type DecidedRecordsPage = z.infer<typeof decidedRecordsPageSchema>;
