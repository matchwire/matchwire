import { isoDatetimeSchema } from "@matchwire/schema";
import {
  addTalentPoolMember,
  addVisibleCandidateToPool,
  resolvePersonByToken,
  withTransaction,
  type Database,
  EvaluationRefusedError,
  getCandidateEvaluation,
  listItemEvaluationsForPerson,
  listPoolMembersForViewer,
  listTalentPools,
  removeTalentPoolMember,
  type SaveCandidateEvaluationInput,
  saveCandidateEvaluation,
  TalentPoolRefusedError,
} from "@matchwire/db";
import type { TalentPoolMemberEntryOutput, ViewerContext } from "@matchwire/schema";
import {
  candidateEvaluationSchema,
  evaluationGradeSchema,
  personItemEvaluationSchema,
  talentPoolEntrySchema,
  talentPoolMemberEntrySchema,
  talentPoolMemberSourceSchema,
} from "@matchwire/schema";
import { z } from "zod";
import {
  listCursorInput,
  listLimitInput,
  nextCursorOutput,
  LAST_PAGE_SENTENCE,
  pageFromArray,
} from "./pagination";
import { employerViewer } from "./employer-viewer";
import { type ToolContext, defineTool, NO_SUBJECT, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * Talent-pool workbench tools are thin delegations to the `@matchwire/db`
 * talent-pool and evaluation choke points, mirroring the `/pools` pages.
 * Tool-layer logic is zero: idempotency, organization isolation, merge semantics,
 * and refusals are seam-owned; seam refusals re-throw
 * verbatim as stable `ToolRefusedError`s (garbage / cross-organization / erased
 * stay ONE indistinguishable shape end to end). Staff manage custom pools through `/pools`.
 */

/**
 * The member-list lane is a thin delegation to the single shared
 * composition `listPoolMembersForViewer` (`@matchwire/db`), the same
 * "list → log → return" core the web `/pools` detail loader reads through,
 * so ordering, evaluation lookup, and exposure-or-fail logging can never
 * drift from the web (ADR-0072: the AI reading a list IS an exposure lane).
 * This wrapper owns only the MCP lane's specifics: the `mcp:talent-pool`
 * surface, no filter and no cap (the tool contract returns every member),
 * and the Date → ISO serialization of the output contract. `pool_not_found`
 * propagates from the seam before anything is logged.
 */
async function listTalentPoolMembersForViewer(
  db: Database,
  context: ViewerContext,
  staffViewer: { personId: string | null },
  poolId: string,
): Promise<TalentPoolMemberEntryOutput[]> {
  const members = await listPoolMembersForViewer(db, context, staffViewer, {
    poolId,
    surface: "mcp:talent-pool",
    viewerToken: context.viewerToken,
  });
  return members.map((member) => ({
    personId: member.personId,
    personToken: member.personToken,
    source: member.source,
    addedAt: member.addedAt.toISOString(),
    contacted: member.contacted,
    card: member.card,
    evaluation: member.evaluation,
  }));
}

/** Seam refusals surface verbatim (stable, non-leaky by construction). */
function rethrowRefusal(error: unknown): never {
  if (error instanceof TalentPoolRefusedError || error instanceof EvaluationRefusedError) {
    throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
  }
  throw error;
}

export const listTalentPoolsTool = defineTool({
  kind: "read",
  name: "list_talent_pools",
  scope: "pool",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "List talent pools",
  description:
    "List company talent pools by name with member, contact and evaluation counts. " +
    "Find the list shown as People on hand by kind=watchlist, since its stored name differs. " +
    "No personal details or impressions. " +
    LAST_PAGE_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    limit: listLimitInput,
    cursor: listCursorInput,
  },
  outputSchema: {
    pools: z
      .array(talentPoolEntrySchema)
      .describe("One page of the organization's pools, name order."),
    nextCursor: nextCursorOutput,
  },
  async handler({ limit, cursor }, ctx) {
    // The staff viewer axis (ADR-0149, the staffJobViewer precedent): the
    // credential's bound person, or nobody (`null`) for an unbound service
    // key — assignee-only jobs' threads then feed no aggregate.
    const pools = await listTalentPools(ctx.db, employerViewer(ctx.viewer), {
      personId: ctx.credential.personId,
    });
    const page = pageFromArray(pools, { limit, cursor, cursorKey: ({ pool }) => pool.id });
    return {
      pools: page.items.map(({ pool, aggregates }) => ({
        id: pool.id,
        kind: pool.kind,
        name: pool.name,
        jobId: pool.jobId,
        aggregates,
      })),
      nextCursor: page.nextCursor,
    };
  },
});

export const listTalentPoolMembersTool = defineTool({
  kind: "read",
  name: "list_talent_pool_members",
  scope: "pool",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "List talent-pool members",
  description:
    "List pool members by latest addition with contact status and company evaluation but no " +
    "contact details. Intent requires openness to work. Each call records a showing of the " +
    "entire pool. " +
    LAST_PAGE_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    poolId: z.uuid().describe("Pool ID from list_talent_pools pools[].id."),
    limit: listLimitInput,
    cursor: listCursorInput,
  },
  outputSchema: {
    members: z.array(talentPoolMemberEntrySchema).describe("One page of members, added desc."),
    nextCursor: nextCursorOutput,
  },
  async handler({ poolId, limit, cursor }, ctx) {
    try {
      const members = await listTalentPoolMembersForViewer(
        ctx.db,
        employerViewer(ctx.viewer),
        // Same staff viewer axis as list_talent_pools: each row's contacted
        // flag rides the credential's bound person (unbound = nobody).
        { personId: ctx.credential.personId },
        poolId,
      );
      const page = pageFromArray(members, {
        limit,
        cursor,
        cursorKey: (member) => member.personId,
      });
      return { members: page.items, nextCursor: page.nextCursor };
    } catch (error) {
      rethrowRefusal(error);
    }
  },
});

const candidateFields = {
  personId: z
    .uuid()
    .optional()
    .describe("ID from list_talent_pool_members or list_pipeline_candidacies."),
  personToken: z.uuid().optional().describe("Candidate token, distinct from a person ID."),
};
const candidateChoice =
  "Pass personId or personToken, never both. Get the token from list_matched_candidates or list_job_interests. ";
type CandidateFields = z.infer<z.ZodObject<typeof candidateFields>>;

function oneCandidate<T extends CandidateFields>(input: T): T {
  if ((input.personId === undefined) === (input.personToken === undefined)) {
    throw new z.ZodError([
      {
        code: "custom",
        path: ["personToken"],
        message: "Pass exactly one of personId or personToken.",
      },
    ]);
  }
  return input;
}

/** Resolution alone grants no access. Both evaluation operations check staff visibility. */
async function evaluationPersonId(ctx: ToolContext, input: CandidateFields) {
  if (input.personId !== undefined) return input.personId;
  const token = input.personToken;
  if (token !== undefined) {
    const person = await withTransaction(ctx.db, (tx) =>
      resolvePersonByToken(tx, employerViewer(ctx.viewer).organizationId, token),
    );
    if (person) return person.personId;
  }
  throw new EvaluationRefusedError("person_not_found");
}

export const getCandidateEvaluationTool = defineTool({
  kind: "read",
  name: "get_candidate_evaluation",
  scope: "evaluation",
  realm: "employer",
  // The rollup's VIEWER is an acting staff member, never the candidate named
  // by `personId`; optional, so a bound credential's own person stands in.
  subject: { field: "viewerPersonId", binding: "ifBoundElseMember" },
  title: "Get candidate evaluation",
  description:
    "Read the company grade and note separately from up to 50 visible request evaluations, newest first. " +
    candidateChoice +
    "Candidates you cannot see through a job look missing. Even an empty save counts. No impression is logged.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    ...candidateFields,
    viewerPersonId: z
      .uuid()
      .optional()
      .describe(
        "Omit on personal connections. Company keys need a staff ID from the company to see request evaluations. Evaluators see none.",
      ),
  },
  refineInput: oneCandidate,
  outputSchema: {
    evaluated: z
      .boolean()
      .describe(
        "False only when the organization has never saved an evaluation of this person; a " +
          "save with no grade and no note still makes it true.",
      ),
    evaluation: candidateEvaluationSchema
      .nullable()
      .describe("The working state; null when never evaluated."),
    requestEvaluations: z
      .array(personItemEvaluationSchema)
      .max(50)
      .describe(
        "Visible evaluations for this candidate from active requests, newest first. Empty if none are visible, the viewer is an evaluator or a company key omits the viewer.",
      ),
  },
  async handler(input, ctx) {
    try {
      const personId = await evaluationPersonId(ctx, input);
      const evaluation = await getCandidateEvaluation(
        ctx.db,
        employerViewer(ctx.viewer),
        { personId: ctx.credential.personId },
        personId,
      );
      // The two reads are independent facts: the organization row never
      // gates the rollup and the rollup never completes the row.
      const viewerPersonId = ctx.credential.personId ?? input.viewerPersonId ?? null;
      const requestEvaluations =
        viewerPersonId === null
          ? []
          : (
              await listItemEvaluationsForPerson(ctx.db, employerViewer(ctx.viewer), {
                personId,
                viewerPersonId,
              })
            ).map((row) => ({ ...row, evaluatedAt: row.evaluatedAt.toISOString() }));
      return {
        evaluated: evaluation !== undefined,
        evaluation: evaluation ?? null,
        requestEvaluations,
      };
    } catch (error) {
      rethrowRefusal(error);
    }
  },
});

export const addTalentPoolMemberTool = defineTool({
  kind: "write",
  name: "add_talent_pool_member",
  scope: "pool",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Add a talent-pool member",
  description:
    "Add one candidate. " +
    candidateChoice +
    "Specify poolId or use watchlist: true for People on hand (kind=watchlist). " +
    "With watchlist: true, the first add creates the list. Only candidates matched to a company job " +
    "or interested in one qualify. " +
    "A token or watchlist: true also requires a candidate visible to you through a job. " +
    "Otherwise you get person_not_found. Repeat adds keep the original source and time. " +
    "No interest or notification.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    poolId: z.uuid().optional().describe("Pool ID from list_talent_pools pools[].id."),
    watchlist: z.literal(true).optional(),
    ...candidateFields,
  },
  refineInput(input) {
    if ((input.poolId === undefined) === (input.watchlist === undefined))
      throw new z.ZodError([
        { code: "custom", path: ["watchlist"], message: "Pass either poolId or watchlist: true." },
      ]);
    return oneCandidate(input);
  },
  outputSchema: {
    poolId: z.uuid().describe("ID of the pool the candidate joined."),
    personId: z.uuid().describe("Candidate ID for this pool membership."),
    source: talentPoolMemberSourceSchema.describe("Provenance of the FIRST add (idempotency)."),
    addedAt: isoDatetimeSchema().describe("When the membership was first created (ISO 8601, UTC)."),
  },
  async handler({ poolId, personId, personToken }, ctx) {
    try {
      const context = employerViewer(ctx.viewer);
      // Keep the organization-wide check for callers that already have both IDs.
      const member =
        personId !== undefined && poolId !== undefined
          ? await addTalentPoolMember(ctx.db, context, { personId, poolId, source: "manual" })
          : await addVisibleCandidateToPool(
              ctx.db,
              context,
              { personId: ctx.credential.personId },
              {
                ...(poolId === undefined ? { watchlist: true } : { poolId }),
                ...(personId === undefined ? { personToken: personToken as string } : { personId }),
              },
            );
      return {
        poolId: member.poolId,
        personId: member.personId,
        source: member.source,
        addedAt: member.createdAt.toISOString(),
      };
    } catch (error) {
      rethrowRefusal(error);
    }
  },
});

export const removeTalentPoolMemberTool = defineTool({
  kind: "write",
  name: "remove_talent_pool_member",
  scope: "pool",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Remove a talent-pool member",
  description:
    "Remove one candidate from a pool. IDEMPOTENT: an absent membership is the same success " +
    "(no existence oracle). No notification, interest, or candidate-visible effect can result.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    poolId: z.uuid().describe("Pool ID from list_talent_pools pools[].id."),
    personId: z.uuid().describe("Member ID from list_talent_pool_members members[].personId."),
  },
  outputSchema: {
    removed: z
      .literal(true)
      .describe("Always true — removal is idempotent; absence was the same success."),
  },
  async handler({ poolId, personId }, ctx) {
    try {
      await removeTalentPoolMember(ctx.db, employerViewer(ctx.viewer), { poolId, personId });
      return { removed: true as const };
    } catch (error) {
      rethrowRefusal(error);
    }
  },
});

export const saveCandidateEvaluationTool = defineTool({
  kind: "write",
  name: "save_candidate_evaluation",
  scope: "evaluation",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Save a candidate evaluation",
  description:
    "Save a private grade and note. " +
    candidateChoice +
    "Candidates you cannot see through a job look missing. Omitted fields stay unchanged. Null clears the grade. Changed notes allow 300 characters. Even an empty first save counts. " +
    "No edit history, interest or notification. Answer requests with save_evaluation_request_item.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    ...candidateFields,
    // Use the same schema objects carried by the seam's contract:
    // imported, never mirrored, so tool-vs-seam drift is unrepresentable.
    grade: evaluationGradeSchema
      .nullable()
      .optional()
      .describe("S | A | B, null clears the grade; omitted = unchanged."),
    note: candidateEvaluationSchema.shape.note
      .optional()
      .describe(
        "Omit to keep the note or send it unchanged, up to 2,000 characters. " +
          "New or changed notes over 300 characters give note_too_long.",
      ),
  },
  refineInput: oneCandidate,
  outputSchema: candidateEvaluationSchema.shape,
  async handler(input, ctx) {
    try {
      // Compile-pinned to the seam input; merge semantics and refusals are
      // seam-owned.
      const seamInput: SaveCandidateEvaluationInput = {
        personId: await evaluationPersonId(ctx, input),
        ...(input.grade !== undefined && { grade: input.grade }),
        ...(input.note !== undefined && { note: input.note }),
      };
      return await saveCandidateEvaluation(
        ctx.db,
        employerViewer(ctx.viewer),
        { personId: ctx.credential.personId },
        seamInput,
      );
    } catch (error) {
      rethrowRefusal(error);
    }
  },
});
