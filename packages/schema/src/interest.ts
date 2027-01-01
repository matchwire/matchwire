import { isoDatetimeSchema } from "./iso-datetime";
import { z } from "zod";
import { writtenBy } from "./text-author";
import type { InterestDirection } from "./candidacy-capture";
import { availabilityWindowSchema, type CandidateProfile, sideJobDesireSchema } from "./candidate";
import { type DesiredSalaryRow, resolveDesiredSalaryRows } from "./salary-rows";
import {
  deriveOpenToSideJob,
  type InterestKind,
  interestKindSchema,
  MOBILITY_LEVELS,
} from "./capture";
import { anonymousCandidateProfileSchema } from "./disclosure";
import { isLaterEvent } from "./event-order";
import { jobFactsSchema } from "./job-facts";
import { STRING_MEDIUM_MAX_LENGTH } from "./string-limits";

/**
 * Pair-interest vocabulary and the pure fold.
 *
 * `interests` is an append-only event stream (ADR-0064): a verb is a new row,
 * never a mutation, and the current state of one person↔job pair is the pure
 * fold {@link resolveInterestState} — `resolveConsentState`-style, invariant
 * under permutation of the input. `@matchwire/db`'s `recordInterest` folds
 * prior/new state through this function to detect the mutual transition; the
 * UI and MCP surfaces read the same folded shape.
 */

/** `interests.direction` value set (mirrors `candidacy-capture`'s type). */
export const INTEREST_DIRECTIONS = [
  "person_to_job",
  "job_to_person",
] as const satisfies readonly InterestDirection[];

export const interestDirectionSchema = z
  .enum(INTEREST_DIRECTIONS)
  .describe(
    'Interest direction: "person_to_job" (candidate → job) or "job_to_person" (a job\'s team → candidate).',
  );

/**
 * Strong verbs set (and overwrite) a side's standing position; the latest one
 * wins. Mutual forms from the candidate's `interested` and the employer's
 * `offered` (the proposal), in either order (product canon §3 5.).
 */
export const STRONG_INTEREST_KINDS = [
  "interested",
  "offered",
  "passed",
  "not_interested",
  "withdrawn",
  "declined",
] as const satisfies readonly InterestKind[];
export type StrongInterestKind = (typeof STRONG_INTEREST_KINDS)[number];

/** Weak verbs annotate a side without ever changing its strong state. */
export const WEAK_INTEREST_KINDS = [
  "saved",
  "dismissed",
] as const satisfies readonly InterestKind[];
export type WeakInterestKind = (typeof WEAK_INTEREST_KINDS)[number];

/**
 * One interest event, camelCase-mirroring an `interests` row. The fold
 * ({@link resolveInterestState}) accepts these as plain data.
 */
export interface InterestEvent {
  /** `interests.id`. */
  id: string;
  direction: InterestDirection;
  kind: InterestKind;
  /** Opaque `subject_token` of the person side of the pair (never PII). */
  personToken: string;
  /** The job side of the pair (`jobs.id`). */
  jobId: string;
  occurredAt: Date;
  createdAt: Date;
}

/**
 * The kind↔direction convention (ADR-0066's capture mapping), as ONE table
 * the write gate (`recordInterest`'s typed refusal) and the fold's
 * loud-misuse check read: `interested`, `passed` and
 * `withdrawn` are the candidate's (`person_to_job`); `offered` (the
 * proposal) and `declined` are the employer's (`job_to_person`). Kinds absent
 * here (the weak verbs, `not_interested`) are direction-free. The one
 * historical exception is read-side only: rows written as `job_to_person` ×
 * `interested` before the proposal vocabulary landed are folded as `offered`
 * ({@link resolveInterestState}) — the stream is append-only, never
 * rewritten — while the WRITE gate refuses that spelling.
 */
export const INTEREST_KIND_DIRECTION: Readonly<Partial<Record<InterestKind, InterestDirection>>> = {
  interested: "person_to_job",
  passed: "person_to_job",
  withdrawn: "person_to_job",
  offered: "job_to_person",
  declined: "job_to_person",
};

/** The convention's message for one violation, or `null` when the pair is admissible. */
export function interestKindDirectionViolation(
  kind: InterestKind,
  direction: InterestDirection,
): string | null {
  const required = INTEREST_KIND_DIRECTION[kind];
  if (required === undefined || required === direction) return null;
  return `${kind} is ${required === "person_to_job" ? "seeker" : "hirer"}-initiated: direction must be ${required}`;
}

/** One side's folded state: the winning strong and weak events, if any. */
export interface InterestSideState {
  /** Latest strong verb ({@link STRONG_INTEREST_KINDS}). */
  strong?: { kind: StrongInterestKind; eventId: string; occurredAt: Date };
  /** Latest weak verb (saved / dismissed) — never affects `strong`. */
  weak?: { kind: WeakInterestKind; eventId: string; occurredAt: Date };
}

/** The folded state of ONE person↔job pair. */
export interface PairInterestState {
  /** The candidate side (direction `person_to_job`). */
  personToJob: InterestSideState;
  /** The employer side (direction `job_to_person`). */
  jobToPerson: InterestSideState;
  /** true iff the candidate side says `interested` AND the employer side says `offered`. */
  mutual: boolean;
}

const STRONG_SET: ReadonlySet<InterestKind> = new Set(STRONG_INTEREST_KINDS);

/**
 * The read-side spelling of one event's kind: a `job_to_person` row written
 * as `interested` before the proposal vocabulary landed IS the employer's
 * proposal, so the fold reads it as `offered` (append-only history, never
 * rewritten). Every other kind is itself.
 */
function foldedKind(event: InterestEvent): InterestKind {
  return event.direction === "job_to_person" && event.kind === "interested"
    ? "offered"
    : event.kind;
}

/**
 * Pure fold: ONE pair's interest events → the pair's current state. Per side (direction), the latest strong
 * verb and the latest weak verb win independently — weak verbs never change the strong state; `mutual` holds
 * iff the candidate side's strong state is `interested` and the employer side's is `offered`, in either
 * order (re-`interested` after a pass/withdrawal, or a re-proposal after a decline, restores mutuality:
 * history is never overwritten, ADR-0064).
 *
 * Events must all belong to a single (personToken, jobId) pair and respect the kind↔direction convention;
 * violations throw so misuse is loud — except the historical `job_to_person` × `interested` spelling, which
 * folds as `offered` ({@link INTEREST_KIND_DIRECTION}).
 */
export function resolveInterestState(events: readonly InterestEvent[]): PairInterestState {
  const pairs = new Set(events.map((event) => `${event.personToken}:${event.jobId}`));
  if (pairs.size > 1) {
    throw new RangeError(
      `resolveInterestState folds ONE person↔job pair's events; got ${pairs.size} pairs`,
    );
  }

  const latest: Record<InterestDirection, { strong?: InterestEvent; weak?: InterestEvent }> = {
    person_to_job: {},
    job_to_person: {},
  };
  for (const event of events) {
    const violation = interestKindDirectionViolation(foldedKind(event), event.direction);
    if (violation !== null) throw new RangeError(violation);
  }
  for (const event of events) {
    const side = latest[event.direction];
    const slot = STRONG_SET.has(event.kind) ? "strong" : "weak";
    const current = side[slot];
    if (!current || isLaterEvent(event, current)) {
      side[slot] = event;
    }
  }

  const fold = (side: { strong?: InterestEvent; weak?: InterestEvent }): InterestSideState => {
    const state: InterestSideState = {};
    if (side.strong) {
      state.strong = {
        kind: foldedKind(side.strong) as StrongInterestKind,
        eventId: side.strong.id,
        occurredAt: side.strong.occurredAt,
      };
    }
    if (side.weak) {
      state.weak = {
        kind: side.weak.kind as WeakInterestKind,
        eventId: side.weak.id,
        occurredAt: side.weak.occurredAt,
      };
    }
    return state;
  };

  const personToJob = fold(latest.person_to_job);
  const jobToPerson = fold(latest.job_to_person);
  return {
    personToJob,
    jobToPerson,
    mutual: personToJob.strong?.kind === "interested" && jobToPerson.strong?.kind === "offered",
  };
}

/**
 * Whether ONE pair holds an OPEN proposal — the employer's `offered` stands,
 * the pair is not mutual, and the candidate has said nothing since the offer
 * (no strong verb, or one that predates the standing `offered`). The single
 * definition the person's match cards, the pass on a card (`passMatchCard`)
 * and the employer's proposal options read; a pass
 * followed by a fresh proposal is open again (a pass adds nothing to
 * history, product canon §3 4.), and a mutual pair is answered.
 */
export function isProposalOpen(state: PairInterestState): boolean {
  const offered = state.jobToPerson.strong;
  if (offered === undefined || offered.kind !== "offered" || state.mutual) return false;
  const answer = state.personToJob.strong;
  return answer === undefined || answer.occurredAt.getTime() < offered.occurredAt.getTime();
}

/** One pair's events in the order the fold reads them, oldest first. */
function inFoldOrder(events: readonly InterestEvent[]): InterestEvent[] {
  return [...events].sort((a, b) => (isLaterEvent(a, b) ? 1 : isLaterEvent(b, a) ? -1 : 0));
}

/**
 * Pure prefix-fold: whether ONE pair's event stream was EVER mutual at any point of its history — the canonical
 * fold ({@link resolveInterestState}) applied to every `(occurredAt, createdAt, id)`-ordered prefix, a reuse
 * and never a re-implementation (ADR-0084). Distinguishes dissolved mutual interest (readable as `ended`, while
 * preserving the record) from a pair that was never mutual: "both sides ever-interested but never
 * simultaneously" (interested → not_interested → the other side's interested) folds false. Pair volumes are
 * tiny (one person × one job), so the quadratic prefix walk is deliberate clarity.
 */
export function wasPairEverMutual(events: readonly InterestEvent[]): boolean {
  const ordered = inFoldOrder(events);
  return ordered.some((_, index) => resolveInterestState(ordered.slice(0, index + 1)).mutual);
}

/**
 * When ONE pair's standing mutual interest began: the instant of the answer
 * that completed it, the later of the two. An answer repeated on a mutual pair
 * completes nothing and does not move it; a pair that was dissolved and
 * completed again starts at the second completion. Null while the pair is not
 * mutual.
 */
export function mutualSince(events: readonly InterestEvent[]): Date | null {
  const ordered = inFoldOrder(events);
  let since: Date | null = null;
  for (const [index, event] of ordered.entries()) {
    if (!resolveInterestState(ordered.slice(0, index + 1)).mutual) since = null;
    else since ??= event.occurredAt;
  }
  return since;
}

/**
 * Boundary gate for `recordInterest` in `@matchwire/db` — the single choke point that appends `interests` rows
 * (impressionInput-style: `organizationId` comes from the `DisclosureContext`, provenance is fixed `"provided"`).
 * `rationale` — the one free text the counterpart never reads (ADR-0064) — is allowed only on the negative
 * verbs `withdrawn`/`declined`; `note` — the one free text the counterpart reads — only on
 * `person_to_job` × `interested`; kind↔direction follows {@link INTEREST_KIND_DIRECTION} (enforced with typed
 * refusals at the choke point).
 */
/**
 * The ceiling of the candidate's note to the company: a short
 * letter, not a message thread — above the MEDIUM tier because the draft the
 * coordinator prepares runs a few paragraphs, below the LONG tier because
 * the company reads it on a card.
 */
export const INTEREST_NOTE_MAX_LENGTH = 2_000;

export const recordInterestInputSchema = z.strictObject({
  actorToken: z
    .uuid()
    .describe("The acting subject's subject_token (candidate or hiring member; never persons.id)."),
  direction: interestDirectionSchema,
  kind: interestKindSchema,
  personToken: z
    .uuid()
    .describe("The person side of the pair, as an opaque subject_token (never persons.id)."),
  jobId: z.uuid().describe("Job ID for these actions."),
  rationale: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe(
      "Optional short reason on withdrawn / declined only — the one free text the counterpart never reads; include no PII about others.",
    ),
  note: z
    .string()
    .trim()
    .min(1)
    .max(INTEREST_NOTE_MAX_LENGTH)
    .optional()
    .describe(
      "Optional note to the company on person_to_job × interested only — the one free text the counterpart reads: before mutual interest on its side, and as the candidate's first bubble when the chat opens.",
    ),
  occurredAt: z.date().optional().describe("When the expression happened (defaults to now)."),
});
export type RecordInterestInput = z.infer<typeof recordInterestInputSchema>;

/** The intent fields `saveIntent` merges into the canonical profile. */
export const intentFieldsSchema = z
  .strictObject({
    mobility: z
      .enum(MOBILITY_LEVELS)
      .optional()
      .describe("Mobility: one of the ordered 3 levels (the intent UI writes only these)."),
    sideJobDesire: sideJobDesireSchema.optional(),
    openToWork: z
      .boolean()
      .optional()
      .describe(
        "Omit openToWork. It follows mobility and is true for open_to_move or actively_looking. A conflicting value prevents the save.",
      ),
    availability: availabilityWindowSchema.optional(),
  })
  .describe("Intent fields to merge into the profile; absent keys stay unchanged.");
export type IntentFields = z.infer<typeof intentFieldsSchema>;

/**
 * Boundary gate for `saveIntent` in `@matchwire/db`: merges the provided
 * intent fields through the canonical profile save path
 * and echoes each CHANGED axis into `availability_signals` in the same
 * transaction.
 */
export const saveIntentInputSchema = z.strictObject({
  personId: z.uuid().describe("Person ID supplied by the connected account. No tool looks it up."),
  intent: intentFieldsSchema,
  expectedVersion: z
    .number()
    .int()
    .nonnegative()
    .describe("The profile version the caller loaded — the optimistic-concurrency token."),
});
export type SaveIntentInput = z.infer<typeof saveIntentInputSchema>;

/**
 * MCP-boundary output projections: Zod contracts for the interest tools'
 * `outputSchema`, mirroring the `@matchwire/db` read-model shapes
 * ({@link PairInterestState}, `PersonInterestEntry`, `JobInterestEntry`).
 * This package cannot depend on `@matchwire/db`, so the
 * compile pin lives at the consumer (`@matchwire/mcp`'s typed conversion
 * functions, so drift in either direction is a type error).
 * Event refs carry ISO date strings at the MCP boundary (Date does not
 * serialize); pair outputs include weak state only for the acting side, and
 * the counterpart's strong verb only while it is positive (`interested` from
 * the candidate, `offered` from the employer).
 */

/** One side's winning strong verb, at the MCP boundary (ISO dates). */
const foldedStrongVerbSchema = z.strictObject({
  kind: z
    .enum(STRONG_INTEREST_KINDS)
    .describe(
      "This side's current response. You see your own latest response even if it is negative.",
    ),
  eventId: z.uuid().describe("Event ID for the most recent action of this type."),
  occurredAt: isoDatetimeSchema().describe("Time of this action (ISO 8601, UTC)."),
});

/** One side's winning weak verb, at the MCP boundary (ISO dates). */
const foldedWeakVerbSchema = z.strictObject({
  kind: z
    .enum(WEAK_INTEREST_KINDS)
    .describe(
      "Latest private Save or Unsave. It never changes interest and the other party cannot see it.",
    ),
  eventId: z.uuid().describe("Event ID for the most recent action of this type."),
  occurredAt: isoDatetimeSchema().describe("Time of this action (ISO 8601, UTC)."),
});

const sideVisibility =
  "Only you see your private Save or Unsave in weak. " +
  "On the other side, strong shows only the candidate's current interest (interested) or the company's current job proposal (offered). " +
  "A missing strong on that side can mean no response or a hidden response such as a pass.";

/** Projection of {@link InterestSideState} with ISO dates, limited to what the audience may read. */
export const interestSideStateSchema = z
  .strictObject({
    strong: foldedStrongVerbSchema.optional(),
    weak: foldedWeakVerbSchema.optional(),
  })
  .describe(sideVisibility);

/** Audience projection of {@link PairInterestState} for tool outputs (ISO dates). */
export const pairInterestStateSchema = z
  .strictObject({
    personToJob: interestSideStateSchema.describe(
      `The candidate side (direction person_to_job). ${sideVisibility}` +
        " On a company connection, check the matching job in list_proposal_options. " +
        'If the candidate passed on the proposal, jobs[].current.state is "passed". The current field can also be null.',
    ),
    jobToPerson: interestSideStateSchema.describe(
      `The employer side (direction job_to_person). ${sideVisibility}`,
    ),
    mutual: z
      .boolean()
      .describe(
        "true when the candidate says interested and the company has proposed the job (offered).",
      ),
  })
  .describe("Current actions and mutual interest for one candidate and job.");
export type PairInterestStateOutput = z.infer<typeof pairInterestStateSchema>;

/** A side's winning verb kinds only (the list read models carry no event refs). */
const sideVerbKindsSchema = z.strictObject({
  strong: z
    .enum(STRONG_INTEREST_KINDS)
    .optional()
    .describe("Latest response that affects interest or a proposal, if any."),
  weak: z
    .enum(WEAK_INTEREST_KINDS)
    .optional()
    .describe("Most recent private Save or Unsave action, if any."),
});

/** Mirror of `@matchwire/db`'s `PersonInterestEntry` (the candidate's own list). */
export const personInterestEntrySchema = z
  .strictObject({
    jobId: z.uuid().describe("Job ID for these actions."),
    jobTitle: writtenBy("company", z.string())
      .nullable()
      .describe("Job title, null if the job is gone."),
    mine: sideVerbKindsSchema.describe("Your actions, including a Pass or withdrawal."),
    employerInterested: z
      .boolean()
      .describe("True if the company's latest response for this job is offered."),
    mutual: z.boolean(),
    // unbounded-string: read-time mirror of `interests.note`, bounded at the write by `recordInterestInputSchema` (INTEREST_NOTE_MAX_LENGTH) — never a caller input here (ADR-0153).
    note: writtenBy("candidate", z.string())
      .nullable()
      .describe(
        "Message sent with the application. The company can read it before mutual interest. Null if none.",
      ),
  })
  .describe("One person↔job pair on the candidate's own interest list.");
export type PersonInterestEntryOutput = z.infer<typeof personInterestEntrySchema>;

/**
 * One row of the candidate's saved/interested-jobs lens (`/search?tab=interests`) — the jobs the person
 * `saved` or where their `interested` stalled (never mutual, never with a candidacy: those pairs live on the
 * board). A RECORD read: frame conditions never predicate it. `@matchwire/db`'s `listInterestLensForPerson`
 * parses each row through this schema (fetched rows only — the ADR-0100 posture). ADR-0084 safety: the shape
 * carries only the person's own weak/strong facts — counterpart negatives and weak verbs are structurally
 * absent.
 */
export const interestLensEntrySchema = z
  .strictObject({
    jobId: z.uuid().describe("Job ID for these actions."),
    kind: z
      .enum(["saved", "interested"])
      .describe(
        'The row\'s strongest fact: "interested" when the person\'s strong verb stands, else "saved".',
      ),
    at: z
      .date()
      .describe(
        "The adopted verb's own occurredAt (list order, newest first): an interested row keeps the interested instant even when a saved row is newer.",
      ),
    companyName: writtenBy("company", z.string()).describe("Current company name."),
    jobTitle: writtenBy("company", z.string())
      .nullable()
      .describe("Current job title, null if the job is gone."),
    facts: jobFactsSchema.nullable().describe("Job details, null if the job is gone."),
  })
  .describe("A job the candidate is interested in.");
export type InterestLensEntry = z.infer<typeof interestLensEntrySchema>;

/** How one pair came into the organization's view (ADR-0143's two arms), at the MCP boundary. */
export const pairOriginOutputSchema = z
  .strictObject({
    kind: z
      .enum(["matched", "expressed_interest"])
      .describe(
        'A standing card in list_matched_candidates is "matched". Otherwise, if the company has seen the candidate for this job, the result is "matched" even for an application from search. A current application without such a showing is "expressed_interest".',
      ),
    at: isoDatetimeSchema().describe(
      "When the standing card was drawn in list_matched_candidates. Otherwise, when the company first saw the candidate for this job (matched) or when the candidate applied (expressed_interest). ISO 8601, UTC.",
    ),
  })
  .describe("The origin of one formed pair.");

/** The employer-side standing state of one proposal row (a job, or the terms row), at the MCP boundary. */
const proposalCurrentStateOutputSchema = z
  .strictObject({
    state: z
      .enum(["waiting", "mutual", "passed"])
      .describe(
        '"waiting" (proposed, awaiting the answer), "mutual", or "passed" (the person passed).',
      ),
    at: isoDatetimeSchema().describe("When that state was reached (ISO 8601, UTC)."),
    threadId: z
      .uuid()
      .nullable()
      .optional()
      .describe("Chat ID when interest is mutual, otherwise absent."),
  })
  .describe("Current status of this proposal.");

/** Mirror of `@matchwire/db`'s `ProposalOption` (the proposal picker's row) with ISO dates. */
export const proposalOptionOutputSchema = z
  .strictObject({
    jobId: z.uuid().describe("Published job ID for a proposal."),
    title: writtenBy("company", z.string().max(STRING_MEDIUM_MAX_LENGTH)).describe(
      "The job's title.",
    ),
    proposable: z
      .boolean()
      .describe(
        "false: propose_jobs refuses this job. A job on hold, filled or closed gives not_accepting. Any other gives cannot_propose and no reason. A proposal already waiting or mutual shows in `current`, not here.",
      ),
    origin: pairOriginOutputSchema
      .optional()
      .describe(
        "How the company came to see the candidate for this job. A proposal alone gives no origin.",
      ),
    // unbounded-string: read-time mirror of `interests.note`, bounded at the write by `recordInterestInputSchema` (INTEREST_NOTE_MAX_LENGTH) — never a caller input here (ADR-0153).
    note: writtenBy("candidate", z.string())
      .optional()
      .describe("Message sent with the application. Read it before proposing. Omitted if none."),
    current: proposalCurrentStateOutputSchema
      .nullable()
      .describe("The pair's standing proposal state; null when nothing stands."),
    facts: jobFactsSchema.describe("Job details for this proposal."),
  })
  .describe("Published job and whether the company can propose it.");
export type ProposalOptionOutput = z.infer<typeof proposalOptionOutputSchema>;

/**
 * Mirror of `@matchwire/db`'s `ProposalTermsOption` (the picker's terms row) with ISO dates:
 * terms independent of any job posting. No conditions are compared, so
 * there is no `proposable` field; `propose_jobs` answers `cannot_propose`
 * with `details.terms: true` when terms proposed alone cannot be proposed,
 * and the row does not say so in advance. The row carries the pair's
 * standing state read from the newest agreement record the reading staff
 * member holds, whatever the record's origin.
 */
export const proposalTermsOptionOutputSchema = z
  .strictObject({
    current: proposalCurrentStateOutputSchema
      .nullable()
      .describe(
        'The newest of the pair\'s agreement records the calling staff member holds, as the picker reads it: "waiting" (a record awaits the person\'s answer — a terms proposal, or one the company recorded in the chat), "mutual" (the person proceeded and selection on these terms is still open), "passed" (the person declined); null when selection on those terms has ended or nothing stands for that staff member. A pass does not guarantee another proposal is available.',
      ),
  })
  .describe(
    "Option to propose terms independent of a posting. Eligibility is checked when the company proposes.",
  );

/** The intent fields a non-self surface may show (shown only while openToWork). */
export const disclosedIntentFieldsSchema = z
  .strictObject({
    mobility: writtenBy("candidate", z.string())
      .optional()
      .describe("Willingness to change jobs: not_looking, open_to_move or actively_looking."),
    sideJobDesire: sideJobDesireSchema.optional(),
    availability: availabilityWindowSchema.optional(),
  })
  .describe("The intent fields a non-self surface may show (only while openToWork).");
export type DisclosedIntentFieldsOutput = z.infer<typeof disclosedIntentFieldsSchema>;

/**
 * The structural subset {@link disclosedIntent} reads — callers with a
 * narrower profile shape than the full `CandidateProfile`, such as web
 * loaders, pass it as-is.
 */
export type DisclosedIntentSource = Pick<
  CandidateProfile,
  "openToWork" | "mobility" | "sideJobDesire" | "availability"
>;

/**
 * The viewer geometry of an intent read (ADR-0117) — a REQUIRED input of
 * {@link disclosedIntent} / {@link candidateCardFields}, so a future
 * cross-organization surface that forgets its scope is a compile error, never an
 * open default (deny-by-default, ADR-0067's discipline). A closed
 * discriminated union; `{ kind: "self" }` is deliberately NOT a member —
 * self surfaces read the raw profile and never call the gate. Future
 * audience categories (`engaged_only`, `connections_only`) enter as
 * additive members under one composition law: every value narrows the
 * disclosure, never widens it.
 */
export type IntentViewerScope =
  /**
   * Reserve this case for a proven audience within the same organization. Employer-facing
   * reads use cross-organization checks even for someone who could belong to that
   * organization (ADR-0117).
   */
  | {
      kind: "intra_organization";
      /**
       * Employment facts that can open the SIDE-JOB arm (ADR-0165): the
       * viewing organization and the person's employer organizations —
       * structural `org_memberships` facts only, at minimum their
       * intersection with the viewer's own org. The side-job axis discloses
       * ONLY when these prove the viewer is not one of the person's
       * employers; an absent field keeps that arm closed (fail-closed —
       * under-disclosure, never over-disclosure). The openToWork arm ignores
       * this field: ADR-0117 §5's intra posture is unchanged.
       */
      sideJobAudience?: {
        /** The viewing org (`organizations.id`). */
        viewerOrgId: string;
        /** Orgs where the person holds an `org_memberships` row. */
        employerOrgIds: readonly string[];
      };
    }
  /** A cross-organization marketplace viewer: intent additionally hides from the candidate's employer orgs without exception and from organizations the candidate excluded. */
  | {
      kind: "cross_organization";
      /** The viewing org (`organizations.id` — the viewer's organization). */
      viewerOrgId: string;
      /**
       * Orgs where the candidate holds an `org_memberships` row — structural
       * employment facts only, never the free-text `work[]` employer names
       * (unverifiable, spoofable via import). Person rows are service-global
       * (one row per human), so membership needs no link-table indirection;
       * Employment verification extends this set, and in the current geometry it can be
       * empty for a cross-organization candidate.
       */
      employerOrgIds: readonly string[];
      /** Organizations the candidate excluded from matching (active `candidate_refusals` rows). */
      deniedOrgIds: readonly string[];
    };

/**
 * The ADR-0084 intent disclosure projection — the ONE implementation,
 * viewer-scoped per ADR-0117, two-axis per ADR-0165. The gate opens when
 * either axis is outward: the derived `openToWork` (job-change axis,
 * unchanged behavior), or the side-job axis (`deriveOpenToSideJob`) — the
 * latter ONLY with audience proof that the viewer is not one of the
 * person's employer orgs (own-employer blind, fail-closed: an
 * intra-organization caller that supplies no `sideJobAudience` keeps the
 * side-job arm closed; the cross-organization arm's existing employer blind
 * covers both axes). A closed gate returns `undefined` (the intent fields
 * must not surface, at every scope), and a cross-organization viewer on the
 * candidate's employer orgs (the `anonymous` level is
 * k=1 re-identifiable by the employer, so consent cannot protect intent
 * from it) or deny list gets `undefined` regardless of axis. Otherwise the
 * explicit mobility / sideJobDesire / availability allowlist (an absent
 * field omits its key; no other profile field ever passes through). The
 * gate only ever NARROWS person-level disclosure (`canDisclose`, ADR-0067)
 * — audience facts prove a blind away on the new axis, never widen the
 * shipped one. Every non-self surface computes its `intent` through this
 * function — never re-implement the projection.
 */
export function disclosedIntent(
  profile: DisclosedIntentSource,
  scope: IntentViewerScope,
): DisclosedIntentFieldsOutput | undefined {
  const sideJobArmOpen =
    deriveOpenToSideJob(profile.sideJobDesire) &&
    (scope.kind === "cross_organization" ||
      (scope.sideJobAudience !== undefined &&
        !scope.sideJobAudience.employerOrgIds.includes(scope.sideJobAudience.viewerOrgId)));
  if (profile.openToWork !== true && !sideJobArmOpen) return undefined;
  if (
    scope.kind === "cross_organization" &&
    (scope.employerOrgIds.includes(scope.viewerOrgId) ||
      scope.deniedOrgIds.includes(scope.viewerOrgId))
  ) {
    return undefined;
  }
  return {
    ...(profile.mobility !== undefined && { mobility: profile.mobility }),
    ...(profile.sideJobDesire !== undefined && { sideJobDesire: profile.sideJobDesire }),
    ...(profile.availability !== undefined && { availability: profile.availability }),
  };
}

/** The structural subset {@link candidateCardFields} reads. */
export type CandidateCardSource = DisclosedIntentSource &
  Pick<CandidateProfile, "skills" | "desiredLocations"> &
  Parameters<typeof resolveDesiredSalaryRows>[0];

/** The four shared card fields — see {@link candidateCardFields}. */
export interface CandidateCardFields {
  skills: string[];
  desiredLocations?: NonNullable<CandidateProfile["desiredLocations"]>;
  /** The resolved per-currency desired-salary rows; omitted when the profile states none. */
  desiredSalaries?: DesiredSalaryRow[];
  intent?: DisclosedIntentFieldsOutput;
}

/**
 * The shared candidate CARD projection: the facet-relevant fields of a
 * card, the same on each surface that calls it — verbatim skill names, declared
 * desiredLocations, the per-currency desired-salary rows the profile
 * RESOLVES to (`resolveDesiredSalaryRows`, the one read seam — never a raw
 * key), and the ADR-0084 gated `intent` via {@link disclosedIntent} under the
 * caller's REQUIRED viewer scope (ADR-0117). An absent field omits its key
 * (no rows = no `desiredSalaries` key). Surfaces spread this and add their
 * own fields (name / score / snippet …); the card TYPES stay
 * independent per-surface contracts on purpose.
 */
export function candidateCardFields(
  profile: CandidateCardSource,
  scope: IntentViewerScope,
): CandidateCardFields {
  const intent = disclosedIntent(profile, scope);
  const desiredSalaries = resolveDesiredSalaryRows(profile);
  return {
    skills: (profile.skills ?? []).map((skill) => skill.name),
    ...(profile.desiredLocations !== undefined && { desiredLocations: profile.desiredLocations }),
    ...(desiredSalaries.length > 0 && { desiredSalaries }),
    ...(intent !== undefined && { intent }),
  };
}

/** Mirror of `@matchwire/db`'s `JobInterestEntry` (a job's interest panel). */
export const jobInterestEntrySchema = z
  .strictObject({
    personToken: z
      .uuid()
      .describe("Opaque candidate reference for this job. Keep it distinct from a person ID."),
    person: z
      .union([
        z.strictObject({
          kind: z.literal("identified"),
          personId: z
            .uuid()
            .describe(
              "Candidate ID available under full disclosure. Use personToken for a proposal.",
            ),
          name: writtenBy("candidate", z.string()),
        }),
        z.strictObject({
          kind: z.literal("anonymous"),
          profile: anonymousCandidateProfileSchema,
        }),
      ])
      .nullable()
      .describe(
        "The candidate's real identity is visible only with full consent. Otherwise the company sees an anonymous profile without intent. Null if the account is gone.",
      ),
    candidateInterested: z
      .boolean()
      .describe("The designed reveal: only the POSITIVE candidate state, never negatives."),
    // unbounded-string: read-time mirror of `interests.note`, bounded at the write by `recordInterestInputSchema` (INTEREST_NOTE_MAX_LENGTH) — never a caller input here (ADR-0153).
    note: writtenBy("candidate", z.string())
      .nullable()
      .describe(
        "The note the candidate sent with their standing interested — read before mutual interest, and their first bubble when the chat opens; null when none rides it. Never a negative's reason.",
      ),
    employer: sideVerbKindsSchema.describe("The company's own actions."),
    mutual: z.boolean(),
    intent: disclosedIntentFieldsSchema
      .optional()
      .describe("Present only while the person's openToWork is on."),
    origin: pairOriginOutputSchema
      .optional()
      .describe(
        "A recorded showing for this job takes precedence over a current application. Without either, origin is absent.",
      ),
  })
  .describe("Candidate shown for this job, with the details the company can see.");
export type JobInterestEntryOutput = z.infer<typeof jobInterestEntrySchema>;
