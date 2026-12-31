import { hasProfileBody } from "./anonymous-profile-return";
import { isoDatetimeSchema, writtenBy } from "@matchwire/schema";
import { employerViewer } from "./employer-viewer";
import {
  fillDesiredOccupations,
  OCCUPATION_ID_SENTENCE,
  type OccupationNamer,
  occupationNamer,
  readerLocale,
} from "./occupation-display";
import {
  passMatchCard,
  CANDIDATE_OR_ENGINE_VIEWER,
  FrameConsultationNotFoundError,
  getJobPosting,
  getPersonToken,
  hasPersonToken,
  IntentOpenToWorkConflictError,
  InterestRefusedError,
  type JobInterestEntry,
  listJobInterests,
  listPersonInterests,
  type PersonInterestEntry,
  ProfileVersionConflictError,
  type RecordInterestResult,
  recordInterest,
  saveIntent,
  withdrawInterest,
} from "@matchwire/db";
import {
  INTEREST_NOTE_MAX_LENGTH,
  JOB_FRAME_AXES,
  type JobFrameAxis,
  type InterestSideState,
  type InterestDirection,
  intentFieldsSchema,
  interestDirectionSchema,
  type JobInterestEntryOutput,
  jobInterestEntrySchema,
  type PairInterestState,
  type PairInterestStateOutput,
  pairInterestStateSchema,
  type PersonInterestEntryOutput,
  personInterestEntrySchema,
  STRONG_INTEREST_KINDS,
  type StrongInterestKind,
  WEAK_INTEREST_KINDS,
} from "@matchwire/schema";
import { z } from "zod";
import { EMPLOYER_ARM_PUBLISHED_JOB_CLAUSE } from "./guidance";
import { isNewMatchingPaused } from "./matching-pause";
import {
  listCursorInput,
  listLimitInput,
  nextCursorOutput,
  LAST_PAGE_SENTENCE,
  pageFromArray,
} from "./pagination";
import { staffJobViewer } from "./job-posting-tools";
import { requireKnownPerson } from "./profile-tools";
import { assertRealmServesArm } from "./realm-arm";
import {
  CONNECTED_PERSON_ID,
  defineTool,
  NO_SUBJECT,
  requiredScopeForTool,
  subjectMembershipRefusal,
  type ToolContext,
  ToolRefusedError,
} from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * Intent/interest MCP tools mirror the intent page over the same
 * `@matchwire/db` choke points (`recordInterest` /
 * `saveIntent` / the two pair list read models) — nothing here writes
 * `interests` / `availability_signals` / `match_outcomes` directly, and no
 * handler re-implements the fold, mutual detection, or the reveal: agents and
 * humans observe identical semantics (ADR-0084).
 *
 * - **Actor = the human principal.** Tools resolve `actorPersonId →
 *   getPersonToken` exactly like the web action; the credential's
 *   `viewerToken` is NEVER the actor — it would hijack the mutual
 *   notification recipient seat (`publishInterestNotifications` notifies the
 *   winning employer event's `actorToken`).
 * - **Strong verbs are decided by the credential alone** on the candidate
 *   face (scope + persona binding, ADR-0105); the employer face additionally
 *   passes only while the pair's job is published (`publishedJob`).
 * - **Weak verbs carry no published-job check**: `saved`/`dismissed`
 *   never change strong state, never notify, and never surface to the
 *   counterpart.
 * - Refs resolve organization-scoped BEFORE the published-job check: unknown and
 *   cross-organization actor/person/job refuse identically (no existence oracle).
 */

/** Stable refusal for any pair ref the caller cannot see — identical for nonexistent and cross-organization actor/person/job. */
const NO_SUCH_REF_MESSAGE = "no such person or job in this organization";
/** Diagnostic only — the wire prose comes from the `subject_not_member` catalog entry. */
const NOT_A_MEMBER_MESSAGE = "the acting person is not a member of this organization";

/** Which side an interest write serves, on the tool whose `direction` picks it. */
const DIRECTION_INSTRUCTION =
  "direction follows the side you act for: person_to_job is the candidate connection's side " +
  "and job_to_person the employer connection's; the other side's value is refused " +
  "(realm_arm_mismatch).";

/** The candidate's token on the proposal tools: where it comes from, and what it is not. */
export const CANDIDATE_TOKEN_SOURCE =
  "Candidate token from list_matched_candidates candidates[].personToken or list_job_interests interests[].personToken. A match supplies the same token as itemRef. Keep it distinct from a person ID.";

/** The input fields both interest write tools share. */
const interestPairInputShape = {
  actorPersonId: z
    .uuid()
    .describe(
      "A personal connection supplies your ID. For a company key, ask your company for the acting member ID. No tool lists all members.",
    ),
  direction: interestDirectionSchema,
  jobId: z
    .uuid()
    .describe(
      "On a candidate connection, use list_jobs_in_frame rows[].jobId or a match ref in get_patrol_digest. On a company connection, use list_job_pipelines pipelines[].jobId.",
    ),
  personToken: z
    .uuid()
    .optional()
    .describe(
      "On a company connection, supply list_job_interests interests[].personToken. On a candidate connection, omit this. The connection identifies the candidate.",
    ),
};

/**
 * Cross-field rules the raw shape cannot express: personToken ⇔ job_to_person,
 * and the proposal vocabulary's homes — `offered` is the employer's move and
 * lives on propose_jobs alone, `passed` is the person's pass on a match card
 * (a proposed job's included) and lives on pass_match_card alone — the card
 * is the standing question the pass answers.
 */
function assertPairTokenRule<
  Input extends {
    direction: "person_to_job" | "job_to_person";
    personToken?: string;
    kind?: string;
    frameAxis?: JobFrameAxis;
  },
>(input: Input): Input {
  const issues: z.core.$ZodIssue[] = [];
  if (
    input.frameAxis !== undefined &&
    (input.direction !== "person_to_job" || input.kind !== "interested")
  ) {
    issues.push({
      code: "custom",
      path: ["frameAxis"],
      message: "Only a candidate applying to a listed job can answer a frame card",
      input: input.frameAxis,
    });
  }
  if (input.kind === "offered") {
    issues.push({
      code: "custom",
      path: ["kind"],
      message: "offered is the employer's proposal — propose it with propose_jobs",
      input: input.kind,
    });
  }
  if (input.kind === "passed") {
    issues.push({
      code: "custom",
      path: ["kind"],
      message: "passed is the pass on a match card — pass the card with pass_match_card",
      input: input.kind,
    });
  }
  if (input.direction === "job_to_person" && input.personToken === undefined) {
    issues.push({
      code: "custom",
      path: ["personToken"],
      message: "personToken is required when direction is job_to_person",
      input: input.personToken,
    });
  }
  if (input.direction === "person_to_job" && input.personToken !== undefined) {
    issues.push({
      code: "custom",
      path: ["personToken"],
      message: "omit personToken for person_to_job — the pair person IS the actor",
      input: input.personToken,
    });
  }
  if (issues.length > 0) throw new z.ZodError(issues);
  return input;
}

/**
 * Both interest verbs are `intent:write`, derived through the one rule rather
 * than restated, so the membership refusal below names exactly the scope the
 * wrapper's own refusals would.
 */
const INTEREST_WRITE_SCOPE = requiredScopeForTool({ scope: "intent", kind: "write" });

/** The one refusal for a pair ref the caller cannot see, whenever it is found missing. */
export function noSuchPair(): ToolRefusedError {
  return new ToolRefusedError(
    NO_SUCH_REF_MESSAGE,
    { code: "not_found" },
    { key: "not_found", values: { resource: "person_or_job" } },
  );
}

/**
 * Resolve the actor and the pair INSIDE the caller's organization, BEFORE any
 * write: a miss on any axis — actor, pair person, job — refuses with ONE
 * identical stable message and writes nothing.
 */
async function resolveActorAndPair(
  ctx: ToolContext,
  input: {
    actorPersonId: string;
    direction: "person_to_job" | "job_to_person";
    personToken?: string;
    frameAxis?: JobFrameAxis;
    jobId: string;
  },
): Promise<{ actorToken: string; personToken: string }> {
  // Before every other line here, so a credential asking for the other
  // realm's arm costs no db read.
  assertRealmServesArm(ctx, input.direction === "job_to_person" ? "employer" : "candidate");
  if (input.frameAxis !== undefined && ctx.credential.personId === null) {
    throw new ToolRefusedError("A frame answer needs the candidate's connection", {
      code: "forbidden",
      reason: "binding_required",
      details: { requiredScope: INTEREST_WRITE_SCOPE },
    });
  }
  if (input.direction === "job_to_person") {
    // The roster fence, on the ONE arm whose actor is employer-side
    // staff. These two tools cannot state it as a declaration the way the
    // employer-realm staff-actor tools do — `realm: "both"` means the actor changes
    // species per call, and `binding` is fixed at definition time — so the
    // fork lives here, at the same place `assertRealmServesArm` already forks,
    // ahead of the actor's own token resolution and of every write. The
    // `person_to_job` arm asks nothing here: only a candidate credential
    // reaches it, and a candidate belongs to no organization (ADR-0070).
    const refusal = await subjectMembershipRefusal(ctx, input.actorPersonId, INTEREST_WRITE_SCOPE);
    if (refusal !== null) throw new ToolRefusedError(NOT_A_MEMBER_MESSAGE, refusal);
  }
  const actorToken = await getPersonToken(ctx.db, input.actorPersonId);
  if (actorToken === null) {
    throw noSuchPair();
  }
  let personToken = actorToken;
  if (input.direction === "job_to_person") {
    // The refine guarantees personToken when the direction is job_to_person.
    personToken = input.personToken as string;
    if (!(await hasPersonToken(ctx.db, personToken))) {
      throw noSuchPair();
    }
  }
  // ADR-0149: the job resolves through the viewer axis of WHO ACTS.
  // `job_to_person` is the employer's verb, so the staff axis applies — an
  // assignee-only job is invisible to a non-assignee credential. The
  // `person_to_job` direction is the candidate's own agent on the candidate's
  // own market axis — a published assignee-only job behaves exactly like any
  // published job for its candidate.
  // The organization travels with the same fork: the employer arm states its
  // own through the named choke, and the candidate arm states that it has none
  // (the candidate/engine viewer never reads it).
  const jobViewer =
    input.direction === "person_to_job" ? CANDIDATE_OR_ENGINE_VIEWER : staffJobViewer(ctx);
  const jobContext = input.direction === "person_to_job" ? null : employerViewer(ctx.viewer);
  if ((await getJobPosting(ctx.db, jobContext, jobViewer, input.jobId)) === null) {
    throw noSuchPair();
  }
  return { actorToken, personToken };
}

/** The one strong verb of each side that the other side may read: its standing positive answer. */
const REVEALED_STRONG_KIND = {
  person_to_job: "interested",
  job_to_person: "offered",
} as const satisfies Record<InterestDirection, StrongInterestKind>;

/** ISO event refs: the acting side whole, the counterpart only while its answer is positive. */
function toSideStateOutput(
  side: InterestSideState,
  sideDirection: InterestDirection,
  actingDirection: InterestDirection,
): PairInterestStateOutput["personToJob"] {
  const isActingSide = sideDirection === actingDirection;
  const isStrongVisible = isActingSide || side.strong?.kind === REVEALED_STRONG_KIND[sideDirection];
  return {
    ...(isStrongVisible &&
      side.strong && {
        strong: {
          kind: side.strong.kind,
          eventId: side.strong.eventId,
          occurredAt: side.strong.occurredAt.toISOString(),
        },
      }),
    ...(isActingSide &&
      side.weak && {
        weak: {
          kind: side.weak.kind,
          eventId: side.weak.eventId,
          occurredAt: side.weak.occurredAt.toISOString(),
        },
      }),
  };
}

/**
 * Audience projection of folded pair state. The counterpart's private annotation
 * and every negative answer are left out, as if that side had never answered (ADR-0084).
 */
export function toPairStateOutput(
  state: PairInterestState,
  direction: InterestDirection,
): PairInterestStateOutput {
  return {
    personToJob: toSideStateOutput(state.personToJob, "person_to_job", direction),
    jobToPerson: toSideStateOutput(state.jobToPerson, "job_to_person", direction),
    mutual: state.mutual,
  };
}

/**
 * Record one verb through THE choke point, mapping its typed refusals
 * verbatim, stable and non-leaky by construction — shared by the
 * strong-verb and weak-verb write tools so both observe identical semantics.
 */
async function recordVerb(
  ctx: ToolContext,
  input: {
    actorPersonId: string;
    direction: "person_to_job" | "job_to_person";
    kind: (typeof STRONG_INTEREST_KINDS)[number] | (typeof WEAK_INTEREST_KINDS)[number];
    jobId: string;
    personToken?: string;
    frameAxis?: JobFrameAxis;
    rationale?: string;
    note?: string;
  },
): Promise<{
  state: PairInterestStateOutput;
  mutual: boolean;
  notificationsPublished: boolean;
}> {
  const { actorToken, personToken } = await resolveActorAndPair(ctx, input);
  let result: Pick<RecordInterestResult, "state" | "notificationsPublished">;
  try {
    if (
      input.direction === "person_to_job" &&
      input.kind === "withdrawn" &&
      input.note === undefined
    ) {
      // The candidate's withdrawal rides the SAME entrance as the job page's
      // hand (ADR-0138 rule 2): appended through the core, and the
      // match card the interest folded reopens with it — a passed card never
      // does. The negative verb publishes nothing, so the flag is vacuous.
      // A note on it falls through to the core, whose `note_not_allowed`
      // refusal stays the one wording (nothing is written either way).
      const withdrawn = await withdrawInterest(ctx.db, {
        actorToken,
        jobId: input.jobId,
        ...(input.rationale !== undefined && { rationale: input.rationale }),
      });
      result = { state: withdrawn.state, notificationsPublished: true };
    } else {
      // Same fork as the job read: the caller's organization is the employer
      // arm's foreign-posting predicate and nothing else — every row this
      // writes is keyed on the JOB's organization (`interests.ts`).
      result = await recordInterest(
        ctx.db,
        input.direction === "job_to_person" ? employerViewer(ctx.viewer) : null,
        {
          actorToken,
          direction: input.direction,
          kind: input.kind,
          personToken,
          jobId: input.jobId,
          ...(input.rationale !== undefined && { rationale: input.rationale }),
          ...(input.note !== undefined && { note: input.note }),
          ...(input.frameAxis !== undefined && { frameAxis: input.frameAxis }),
          // The candidate's own hand meets the organization arm of the
          // recruitment gate (ADR-0133): the choke asks the seam for the
          // job's organization on `interested` alone and refuses with the
          // seat's reason, so the agent reads one `job_not_accepting`.
          ...(input.direction === "person_to_job" && {
            organizationMatchingPaused: isNewMatchingPaused,
          }),
        },
      );
    }
  } catch (error) {
    // On the person's own arm, a person or job gone between the check above
    // and this write is the pair the check would not have found: the same
    // kind and the same words, so the answer to one input does not depend on
    // when it was read. The employer arm's refusals stay the seam's own.
    if (
      error instanceof InterestRefusedError &&
      input.direction === "person_to_job" &&
      (error.reason === "person_not_found" || error.reason === "job_not_found")
    ) {
      throw noSuchPair();
    }
    if (error instanceof InterestRefusedError || error instanceof FrameConsultationNotFoundError) {
      throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
    }
    throw error;
  }
  return {
    state: toPairStateOutput(result.state, input.direction),
    mutual: result.state.mutual,
    notificationsPublished: result.notificationsPublished,
  };
}

const pairStateOutputShape = {
  state: pairInterestStateSchema,
  mutual: z
    .boolean()
    .describe(
      "True when the candidate's interest and the company's proposal are both current, as in state.mutual.",
    ),
  notificationsPublished: z
    .boolean()
    .describe("False if notification failed. The change in interest was saved."),
};

export const expressInterestTool = defineTool({
  kind: "write",
  name: "express_interest",
  scope: "intent",
  realm: "both",
  subject: { field: "actorPersonId", binding: "ifBound" },
  title: "Apply for a job or withdraw, or decline a candidate's interest",
  description:
    "Apply for a job as the candidate or record either side's response. On a person's " +
    "connection, first check get_disclosure_policies, get_disclosure_ledger and " +
    "list_material_disclosures. Explain what the company can read and that these checks omit " +
    "contacts it already has. Applying first reveals no new name, contacts or documents, but " +
    "the company can read the optional note immediately. On a person's connection, use the " +
    "person's words or a draft from get_patrol_digest or get_interest_note_draft. A proposal " +
    "and application in either order make interest mutual immediately, notify both sides and " +
    "open or retarget the chat. Name and full profile open by default. Settings may open " +
    "contacts or documents, as may earlier document grants. Contact grants are final and " +
    "document copies cannot be recalled. Neither side can undo mutual interest. On a " +
    "company's connection, use transition_candidacy with jobId to pass then, or propose_jobs " +
    "to propose. " +
    EMPLOYER_ARM_PUBLISHED_JOB_CLAUSE +
    " On a person's connection, interested requires open recruitment regardless of external " +
    "listing dates or withdrawal. It settles a match card and withdrawn reopens it. On a " +
    "person's connection, use pass_match_card to pass and answer_proposal for terms " +
    "independent of a posting. On a person's connection, to apply from a frame card, use " +
    "person_to_job and interested with frameJobs[].jobId as jobId and ref as frameAxis. " +
    "This also sets the card aside. Otherwise omit frameAxis.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    ...interestPairInputShape,
    frameAxis: z
      .enum(JOB_FRAME_AXES)
      .optional()
      .describe("Only for a candidate applying from a frame card."),
    kind: z
      .enum(STRONG_INTEREST_KINDS)
      .describe(
        "Use interested to apply or answer Interested. Other responses are not_interested, withdrawn and declined. The latest response counts. offered and passed are refused. Companies propose with propose_jobs. Candidates pass with pass_match_card. Use annotate_interest for a private Save or Unsave.",
      ),
    rationale: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe(
        "Optional short reason on withdrawn / declined only — never surfaces " +
          "to the counterpart; include no PII about others.",
      ),
    note: z
      .string()
      .trim()
      .min(1)
      .max(INTEREST_NOTE_MAX_LENGTH)
      .optional()
      .describe(
        "Optional note to the company, on person_to_job × interested only (note_not_allowed " +
          "elsewhere). The company reads it before mutual interest; when the pair becomes mutual " +
          "it becomes the person's first message in the chat. On a person's connection, send the " +
          "person's own words or the draft get_interest_note_draft returns for the job (the " +
          "match " +
          "card's, or the one kept for a job the person found), as the person would write it.",
      ),
  },
  outputSchema: pairStateOutputShape,
  refineInput: assertPairTokenRule,
  publishedJob: async (input, ctx) => {
    await resolveActorAndPair(ctx, input);
    return input.jobId;
  },
  async handler(input, ctx) {
    return await recordVerb(ctx, input);
  },
});

/** Stable refusal when the pair holds no open match card — nothing to pass, nothing written. */
const NO_OPEN_CARD_MESSAGE = "no open match card for this job";

export const passMatchCardTool = defineTool({
  kind: "write",
  name: "pass_match_card",
  scope: "intent",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Pass on a matched job",
  description:
    "Pass on a matched job or an open job proposal. Use the match ref from get_patrol_digest " +
    "as jobId. The card leaves the round. Only a company with an open proposal sees the pass " +
    "and may propose again. The pass on that proposal appears in list_person_interests. " +
    "Nobody is notified. Without an open card or proposal nothing is written. To apply " +
    "instead use express_interest with the jobId and an optional note.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    // NOT idempotent: the second call finds no open card and refuses.
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    jobId: z.uuid().describe("Job ID from get_patrol_digest ref for a match."),
  },
  outputSchema: {
    jobId: z.uuid().describe("ID of the job you passed on."),
    passedAt: isoDatetimeSchema().describe("When the pass was recorded (ISO 8601, UTC)."),
  },
  async handler(input, ctx) {
    await requireKnownPerson(ctx, input.personId);
    // No clock of this door's own: the writer reads the instant after its
    // locks, and `passedAt` is the one the rows were written with.
    const passed = await passMatchCard(ctx.db, {
      personId: input.personId,
      jobId: input.jobId,
    });
    if (passed === null) {
      throw new ToolRefusedError(NO_OPEN_CARD_MESSAGE, { code: "refused", reason: "no_open_card" });
    }
    return { jobId: input.jobId, passedAt: passed.passedAt.toISOString() };
  },
});

export const annotateInterestTool = defineTool({
  kind: "write",
  name: "annotate_interest",
  scope: "intent",
  realm: "both",
  subject: { field: "actorPersonId", binding: "ifBound" },
  title: "Save or Unsave a job or a candidate privately",
  description:
    "Use saved to Save a job or a candidate for a job, and dismissed to Unsave. " +
    "The latest action counts. Both actions stay private, send no notification, leave the job " +
    "in search and in the candidate's lists, and do not change interest. " +
    DIRECTION_INSTRUCTION,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    ...interestPairInputShape,
    kind: z
      .enum(WEAK_INTEREST_KINDS)
      .describe(
        "saved means Save. dismissed means Unsave. Both are private, leave the job listed and keep interest unchanged. Use express_interest to apply.",
      ),
  },
  outputSchema: pairStateOutputShape,
  refineInput: assertPairTokenRule,
  async handler(input, ctx) {
    return await recordVerb(ctx, input);
  },
});

export const saveIntentTool = defineTool({
  kind: "write",
  name: "save_intent",
  scope: "intent",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "Save intent fields",
  description:
    "Update the person's job search intention, sideJobDesire or availability. Read " +
    "get_candidate_profile and pass its version as expectedVersion. Omitted fields stay " +
    "unchanged. Each changed axis records a signal. openToWork follows mobility and is true " +
    "from open_to_move up. A contradictory openToWork prevents the entire write.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    intent: intentFieldsSchema,
    expectedVersion: z
      .number()
      .int()
      .nonnegative()
      .describe(
        "Version from get_candidate_profile.version. After a conflict read the profile again before retrying.",
      ),
  },
  outputSchema: {
    version: z.number().int().positive().describe("The newly appended profile version."),
    emittedSignalKinds: z
      .array(writtenBy("matchwire", z.string()))
      .describe(
        "Signals for changed preferences, one per change in the order recorded. Empty if none changed. Changes to openToWork or weeklyHours alone give no signal.",
      ),
  },
  async handler(input, ctx) {
    await requireKnownPerson(ctx, input.personId);
    let version: number;
    let emittedSignalKinds: string[];
    try {
      const result = await saveIntent(ctx.db, input, {
        source: "mcp",
        operation: ctx.activity?.operation ?? null,
      });
      version = result.version;
      emittedSignalKinds = result.emittedSignals.map((signal) => signal.kind);
    } catch (error) {
      // The optimistic-concurrency reject names expected + latest (stable,
      // non-leaky), so surface it verbatim and let the agent re-read. The
      // openToWork-derivation conflict has the same posture: an
      // educational, verbatim-safe refusal teaching the derivation rule.
      if (
        error instanceof ProfileVersionConflictError ||
        error instanceof IntentOpenToWorkConflictError
      ) {
        throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
      }
      throw error;
    }
    // The save's enqueues ride the choke point's transaction, so there is
    // nothing to pair here.
    return { version, emittedSignalKinds };
  },
});

/** Compile pins require database read models to satisfy the schema mirrors. */
const toPersonInterestEntryOutput = (entry: PersonInterestEntry): PersonInterestEntryOutput =>
  entry;
/**
 * ISO-string mirror of one panel entry (compile pin: db type in, schema type
 * out) — `origin.at` is a Date on the db side, and the anonymous arm's
 * desired occupations carry the reader's-language names (`name` is the
 * answer's one read).
 */
const toJobInterestEntryOutput = (
  { origin, person, ...entry }: JobInterestEntry,
  name: OccupationNamer,
): JobInterestEntryOutput => ({
  ...entry,
  person:
    person?.kind === "anonymous"
      ? { kind: "anonymous", profile: fillDesiredOccupations(person.profile, name) }
      : person,
  ...(origin !== undefined && { origin: { kind: origin.kind, at: origin.at.toISOString() } }),
});

export const listPersonInterestsTool = defineTool({
  kind: "read",
  name: "list_person_interests",
  scope: "intent",
  realm: "candidate",
  subject: { field: "personId", binding: "required" },
  title: "List a person's interest pairs",
  description:
    "List activity on jobs across companies, including unanswered proposals, " +
    "most recent activity first. See applications, privately saved jobs, the person's own negative " +
    "responses, current application notes and mutual interest. A lost mutual interest " +
    "disappears. The company's negative answers and reasons stay private. " +
    LAST_PAGE_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z.uuid().describe(CONNECTED_PERSON_ID),
    limit: listLimitInput,
    cursor: listCursorInput,
  },
  outputSchema: {
    interests: z
      .array(personInterestEntrySchema)
      .describe("One page of the person's pairs, most recently active first."),
    nextCursor: nextCursorOutput,
  },
  async handler({ personId, limit, cursor }, ctx) {
    // The caller IS the person, so the read is their whole cross-employer
    // list, with no organization to narrow by (ADR-0070). The company's own
    // reading of its pairs is list_job_interests.
    const entries = await listPersonInterests(ctx.db, personId);
    // The pair axis is (person × job) with the person fixed — jobId is the
    // unique per-item key.
    const page = pageFromArray(entries, { limit, cursor, cursorKey: (entry) => entry.jobId });
    return { interests: page.items.map(toPersonInterestEntryOutput), nextCursor: page.nextCursor };
  },
});

export const listJobInterestsTool = defineTool({
  kind: "read",
  name: "list_job_interests",
  scope: "intent",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "List a job's interest panel",
  description:
    "List applications and pairs with company actions for a job. Read note before answering. " +
    "Negative candidate actions stay private. Without full consent the candidate stays " +
    "anonymous. Missing intent may reflect privacy, current employment or exclusion. Never " +
    "infer the person is not looking. Even for an application from search, origin.kind " +
    "is matched if the company was shown the candidate for this job. Otherwise a current " +
    "application gives expressed_interest. Without either, origin is absent. Another " +
    "company's job returns nothing. " +
    LAST_PAGE_SENTENCE +
    " " +
    OCCUPATION_ID_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    limit: listLimitInput,
    cursor: listCursorInput,
  },
  outputSchema: {
    interests: z.array(jobInterestEntrySchema).describe("One page of the job's panel entries."),
    nextCursor: nextCursorOutput,
  },
  async handler({ jobId, limit, cursor }, ctx) {
    const entries = await listJobInterests(
      ctx.db,
      employerViewer(ctx.viewer),
      staffJobViewer(ctx),
      jobId,
    );
    // The pair axis is (person × job) with the job fixed — the opaque
    // personToken is the unique per-item key (present on every projection).
    const page = pageFromArray(entries, { limit, cursor, cursorKey: (entry) => entry.personToken });
    const name = await occupationNamer(
      ctx,
      await readerLocale(ctx),
      page.items.map((entry) =>
        entry.person?.kind === "anonymous" ? entry.person.profile.desiredOccupations : undefined,
      ),
    );
    const interests = page.items.map((entry) => toJobInterestEntryOutput(entry, name));
    if (ctx.stageProfile)
      for (const { personToken, person } of interests)
        if (person?.kind === "anonymous" && hasProfileBody(person.profile))
          ctx.stageProfile({ surface: "list_job_interests", personToken });
    return {
      interests,
      nextCursor: page.nextCursor,
    };
  },
});
