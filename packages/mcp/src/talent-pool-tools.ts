import { isoDatetimeSchema } from "@matchwire/schema";
import {
  addTalentPoolMember,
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
import { defineTool, NO_SUBJECT, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * Talent-pool workbench tools are thin delegations to the `@matchwire/db`
 * talent-pool and evaluation choke points, mirroring the `/pools` pages.
 * Tool-layer logic is zero: idempotency, organization isolation, merge semantics,
 * and refusals are seam-owned; seam refusals re-throw
 * verbatim as stable `ToolRefusedError`s (garbage / cross-organization / erased
 * stay ONE indistinguishable shape end to end). Pool lifecycle (create /
 * rename / delete) remains human-only through `/pools`.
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
    "List company talent pools by name, including any interest watchlist, with member, " +
    "contact and evaluation counts. No personal details or impressions. " +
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
    "Read the company's quick grade and note separately from up to 50 visible request " +
    "evaluations, newest first. Only full staff members can read candidates matched to or " +
    "interested in a visible job. Assignee restrictions apply and agreed terms follow role " +
    "access. Other candidates look missing. A first save sets evaluated true even without " +
    "grade or note. Reading records no impression.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    personId: z
      .uuid()
      .describe(
        "Candidate ID from list_talent_pool_members members[].personId or list_pipeline_candidacies candidacies[].personId.",
      ),
    viewerPersonId: z
      .uuid()
      .optional()
      .describe(
        "Viewer ID. Omit on a personal connection. For a company key, ask the company for the staff ID. No tool lists all members. Omitting it on a company key or naming an evaluator returns no request evaluations.",
      ),
  },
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
  async handler({ personId, viewerPersonId: namedViewer }, ctx) {
    try {
      const evaluation = await getCandidateEvaluation(
        ctx.db,
        employerViewer(ctx.viewer),
        { personId: ctx.credential.personId },
        personId,
      );
      // The two reads are independent facts: the organization row never
      // gates the rollup and the rollup never completes the row.
      const viewerPersonId = ctx.credential.personId ?? namedViewer ?? null;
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
    "Add one candidate to a pool (including the interest watchlist) with source `manual`: " +
    "a tool call is the operator's manual act. IDEMPOTENT: an existing membership is " +
    "returned unchanged (the first add's source is preserved). Only a candidate the " +
    "organization already met (matched to one of its jobs, or who sent it an interest) " +
    "can be added; any other `personId` is refused with `person_not_found`, the same as an " +
    "id that names no one. No notification, interest, or candidate-visible effect can result.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    poolId: z.uuid().describe("Pool ID from list_talent_pools pools[].id."),
    personId: z
      .uuid()
      .describe("Candidate ID from list_pipeline_candidacies candidacies[].personId."),
  },
  outputSchema: {
    poolId: z.uuid().describe("ID of the pool the candidate joined."),
    personId: z.uuid().describe("Candidate ID for this pool membership."),
    source: talentPoolMemberSourceSchema.describe("Provenance of the FIRST add (idempotency)."),
    addedAt: isoDatetimeSchema().describe("When the membership was first created (ISO 8601, UTC)."),
  },
  async handler({ poolId, personId }, ctx) {
    try {
      const member = await addTalentPoolMember(ctx.db, employerViewer(ctx.viewer), {
        poolId,
        personId,
        source: "manual",
      });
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
    "Save the company's private quick grade and note for a candidate matched to or " +
    "interested in a visible job. Use save_evaluation_request_item for a request instead. " +
    "Omitted fields stay unchanged. Null clears the grade. A changed note allows 300 " +
    "characters. No edit history is kept. A first save counts even with empty fields. " +
    "Identical saves change nothing. Other candidates look missing. No interest, " +
    "candidate-visible change or notification results.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    personId: z
      .uuid()
      .describe(
        "Candidate ID from list_pipeline_candidacies candidacies[].personId or list_talent_pool_members members[].personId.",
      ),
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
  outputSchema: candidateEvaluationSchema.shape,
  async handler(input, ctx) {
    // Compile-pinned to the seam input; merge semantics and refusals are
    // seam-owned.
    const seamInput: SaveCandidateEvaluationInput = {
      personId: input.personId,
      ...(input.grade !== undefined && { grade: input.grade }),
      ...(input.note !== undefined && { note: input.note }),
    };
    try {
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
