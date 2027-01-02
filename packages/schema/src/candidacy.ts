import { z } from "zod";
import { writtenBy } from "./text-author";
import { isoDatetimeSchema } from "./iso-datetime";
import { interviewSlotSnapshotSchema } from "./interview-slot";
import { employmentTypeSchema } from "./job";

/**
 * Canonical candidacy contract + state machine (ADR-0066).
 *
 * ONE state machine (research 01 §1: mature systems converge on "durable
 * person + context role"). The transition table below is the contract — plain
 * data plus pure helpers, no statechart runtime — and every writer (DB, UI,
 * MCP) enforces it at its own boundary with the same helper.
 *
 * Converting any candidacy creates an employment (`source: "converted"`,
 * `candidacyId` set). Replacing an active employment requires the employer
 * to identify it and decide when and why it ended.
 */

/**
 * The eight candidacy states. A final hire decision maps to `accepted`; a completed placement maps to
 * `converted` (Greenhouse's hired/converted distinction, research 01 §9-3). `hired` stays reserved for the
 * `match_outcomes` label vocabulary.
 */
export const candidacyStateSchema = z
  .enum([
    "applied",
    "screening_passed",
    "interviewing",
    "offered",
    "accepted",
    "converted",
    "withdrawn",
    "declined",
  ])
  .describe(
    "Selection stage. The stages run from applied through screening_passed, interviewing, offered and accepted to converted. Candidates can end selection with withdrawn and companies with declined.",
  );
export type CandidacyState = z.infer<typeof candidacyStateSchema>;

/**
 * Active (non-terminal) states in pipeline order. Forward jumps are allowed
 * (a scout can go `applied` → `offered`); backward transitions never — a
 * regression is a terminal plus a new candidacy.
 */
export const ACTIVE_CANDIDACY_STATES = [
  "applied",
  "screening_passed",
  "interviewing",
  "offered",
  "accepted",
] as const satisfies readonly CandidacyState[];

/**
 * The active states BEFORE the employer's offer record — the post-interview
 * readers' state gate. "The interview happened" is a derivation
 * over the shipped slot state (`interview-done.ts`), never a state, and the
 * first interview runs on the record the room opened at `applied` while
 * `interviewing` stays the employer's optional stamp; so every reader of
 * "after the interview, before a verdict" (the completion scan, the
 * candidate's continue card, the debrief re-ask, the employer's
 * post-interview advance leg) keys on INTERVIEW_DONE ∧ an unrecorded verdict
 * ∧ THIS set, and never on the `interviewing` stamp. These readers stop
 * before `offered`. On entry to `offered` or `accepted`, `transitionCandidacyCore`
 * in `packages/db/src/candidacies.ts` records `passed` for every completed,
 * confirmed slot of the candidacy that still lacks an employer verdict.
 * A test checks that this set contains the states in `ACTIVE_CANDIDACY_STATES`
 * up to but excluding `offered`.
 */
export const PRE_OFFER_CANDIDACY_STATES = [
  "applied",
  "screening_passed",
  "interviewing",
] as const satisfies readonly CandidacyState[];

/** Terminal states: no outgoing edges. */
export const TERMINAL_CANDIDACY_STATES = [
  "converted",
  "withdrawn",
  "declined",
] as const satisfies readonly CandidacyState[];

/**
 * The declarative transition table — the canonical artifact (trivially portable to SQL CHECKs, UI, or MCP
 * schemas later):
 *
 * - Active states are ordered; any strictly-forward move is allowed, backward and self-transitions never.
 * - `withdrawn` and `declined` are reachable from every active state.
 * - Only an accepted candidacy can become a recorded hire (`converted`).
 * - Terminals have no outgoing edges.
 */
export const CANDIDACY_TRANSITIONS: Readonly<Record<CandidacyState, readonly CandidacyState[]>> = {
  applied: ["screening_passed", "interviewing", "offered", "accepted", "withdrawn", "declined"],
  screening_passed: ["interviewing", "offered", "accepted", "withdrawn", "declined"],
  interviewing: ["offered", "accepted", "withdrawn", "declined"],
  offered: ["accepted", "withdrawn", "declined"],
  accepted: ["converted", "withdrawn", "declined"],
  converted: [],
  withdrawn: [],
  declined: [],
};

export interface CandidacyStateEdge {
  from: CandidacyState;
  to: CandidacyState;
}

export function canTransitionCandidacy({ from, to }: CandidacyStateEdge): boolean {
  return CANDIDACY_TRANSITIONS[from].includes(to);
}

/**
 * The locked shape that the append-only `candidacy_transitions` capture
 * table records for funnel history. The actor stays an opaque
 * `subject_token` with no org-membership semantics.
 */
export const candidacyTransitionEventSchema = z
  .strictObject({
    from: candidacyStateSchema,
    to: candidacyStateSchema,
    occurredAt: isoDatetimeSchema().describe(
      "When the transition happened, ISO 8601 datetime (UTC).",
    ),
    actorToken: z
      .uuid()
      .optional()
      .describe("Opaque reference to the person who made this change, if known."),
  })
  .refine((event) => canTransitionCandidacy({ from: event.from, to: event.to }), {
    message: "from -> to must be an allowed candidacy transition",
    path: ["to"],
  })
  .describe(
    "Change of selection stage. Only the allowed moves from one stage to a different stage are valid.",
  );
export type CandidacyTransitionEvent = z.infer<typeof candidacyTransitionEventSchema>;

/**
 * Output mirrors for the selection MCP tools: `Date` → ISO string
 * at the MCP boundary. Compile-pinned in `packages/mcp` to the
 * `@matchwire/db` read-model types via typed conversion functions (drift =
 * type error). Additive exports only.
 */

/** One written candidacy (mirror of `@matchwire/db`'s `CandidacyRow` + the pre-resolved seat). */
export const candidacySnapshotSchema = z
  .strictObject({
    candidacyId: z.uuid().describe("Selection ID for viewing or updating this selection."),
    jobId: z.uuid().nullable().describe("Job ID for this selection, null for agreed terms."),
    agreementId: z
      .uuid()
      .nullable()
      .describe(
        "Agreement ID for selection on agreed terms. Exactly one of agreementId and jobId is set.",
      ),
    state: candidacyStateSchema,
    profileVersion: z
      .int()
      .min(1)
      .nullable()
      .describe("Profile version when the record was created, null if none existed."),
    appliedAt: isoDatetimeSchema().describe(
      "When selection began (ISO 8601, UTC). If the record only logs an end, this is when interest became mutual or the candidate agreed to the terms.",
    ),
    stateChangedAt: isoDatetimeSchema().describe(
      "When the current state was entered, ISO 8601 datetime (UTC).",
    ),
  })
  .describe("Selection record after the change, including the stage and the job or agreed terms.");
export type CandidacySnapshotOutput = z.infer<typeof candidacySnapshotSchema>;

/** One row in the person's own selection list (mirror of `@matchwire/db`'s `CandidacyListEntry`). */
export const candidacyListEntrySchema = z
  .strictObject({
    ...candidacySnapshotSchema.shape,
    endedBeforeStart: z
      .boolean()
      .describe(
        "True when the record exists only to log an end before the company proposed an interview. Report only the end. Neither appliedAt nor the applied state means a new application or a selection start in this case.",
      ),
    jobTitle: writtenBy("company", z.string())
      .nullable()
      .describe("Current job title, null for agreed terms without a posting."),
    jobPublished: z
      .boolean()
      .describe(
        "True for a published job. False for an unpublished job or for terms independent of a job.",
      ),
  })
  .describe(
    "One selection record on the person's own list, with the job title and published flag — both null / false on the agreed terms.",
  );
export type CandidacyListEntryOutput = z.infer<typeof candidacyListEntrySchema>;

/**
 * The employment record a conversion (`converted`) transition created, as a write result: the projection of
 * `@matchwire/db`'s `EmploymentRow` the conversion tools return — always `active`, `source: "converted"`, so
 * only the tenure facts the caller provided (or the seam defaulted) surface.
 */
export const employmentSnapshotSchema = z
  .strictObject({
    startDate: z.iso
      .date()
      .describe(
        "Joining or transfer date (YYYY-MM-DD). Only a hire without a prior employment can default to the conversion's UTC date.",
      ),
    title: writtenBy("company", z.string().min(1))
      .optional()
      .describe("Role title (non-empty), when provided."),
    employmentType: employmentTypeSchema.optional(),
  })
  .describe(
    "The new active employment created by conversion. An existing active employment blocks conversion unless the employer explicitly ends it in the same operation.",
  );
export type EmploymentSnapshotOutput = z.infer<typeof employmentSnapshotSchema>;

/** The selection record detail (mirror of `@matchwire/db`'s `CandidacyDetail`). */
export const candidacyDetailSchema = z
  .strictObject({
    ...candidacyListEntrySchema.shape,
    threadId: z
      .uuid()
      .nullable()
      .describe("Chat ID for reading the discussion with the company, null if no chat is open."),
    transitions: z
      .array(candidacyTransitionEventSchema)
      .describe(
        "Stage changes, oldest first. When endedBeforeStart is true, applied is only the source state of the recorded end.",
      ),
    slots: z
      .array(interviewSlotSnapshotSchema)
      .describe(
        "All interview slots for this selection, earliest first and then by ID, including cancelled slots.",
      ),
  })
  .describe(
    "The selection record detail: the list entry plus the pair's chat, its ordered history and interview slots.",
  );
export type CandidacyDetailOutput = z.infer<typeof candidacyDetailSchema>;
