import { isoDatetimeSchema, writtenBy } from "@matchwire/schema";
import {
  approveBriefRevisionProposal,
  BriefRevisionRefusedError,
  countJobFitReadings,
  dismissBriefRevisionProposal,
  getBriefRevisionProposal,
  getJobBriefRecord,
  resolveBriefRevisionEvidence,
} from "@matchwire/db";
import { BRIEF_REVISION_KINDS } from "@matchwire/schema";
import { z } from "zod";
import { employerViewer } from "./employer-viewer";
import { NO_SUCH_JOB_MESSAGE, requireVisibleJobPosting } from "./job-posting-tools";
import { rethrowJobRefusal } from "./org-brief-defaults-tools";
import { MEMBER_PERSON_ID, defineTool, NO_SUBJECT, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * The brief-revision proposal over the employer MCP: the nightly
 * scan (`agent:brief_revision_scan`) folds a job's decline reasons
 * and evaluation notes into ONE pending proposal of edits to the private
 * brief, and the staff member — or the agent acting for them — reads it,
 * applies the items they choose (the approval action on screen), or dismisses it. Product
 * canon §5: UI and MCP have the same scope, so these three tools are the job
 * room's panel verbatim, over the same `@matchwire/db` choke
 * (`job-brief-revision-proposals.ts`). The verb is spelled "apply" on this
 * surface because `governance-wall.test.ts` retires the approval-gate
 * spelling from every tool name (ADR-0108) — the choke keeps its own name.
 * Applying composes the CHOSEN items
 * from the STORED payload (never caller text), saves through `saveJobBrief`
 * (version bump + version row + the ADR-0146 lint) and enqueues the fit re-judgment
 * in ONE transaction; dismissal decides the row. Nothing applies on its own —
 * a proposal stays a draft until a person or their agent decides it.
 *
 * - `scope: "brief"`, `realm: "employer"`: the proposal is judgment material
 *   about the private brief, never candidate-visible; the sweep in
 *   `brief-invisibility.test.ts` pins that its vocabulary appears in no
 *   other tool's contract.
 * - Every tool resolves job visibility through the posting read path first,
 *   so an invisible job (nonexistent, cross-organization, assignee-only
 *   invisible, garbage id) refuses with the byte-identical `not_found`
 *   message — the read never says whether a proposal is pending.
 * - Each decision names the acting staff member (`actorPersonId`,
 *   `ifBoundElseMember`): a bound credential decides only as its own person;
 *   an unbound service key decides only for a member of its own organization's
 *   roster. The row keeps the decision and its time, not the person.
 * - The read returns the pending proposal only: a decided one has left the
 *   screen, and the MCP has the same range.
 */

const ITEM_ID_MAX = 64;

const evidenceEntrySchema = z.object({
  id: z.uuid().describe("ID of the decline or evaluation supporting this change."),
  source: z
    .enum(["decline", "evaluation"])
    .describe(
      "decline — a recorded decline of a candidate on this job; evaluation — a staff evaluation note.",
    ),
  // unbounded-string: read mirror of closed-set columns bounded at their write boundaries (MATCH_DECLINE_KINDS for the decline kind, the S|A|B grade CHECK for the evaluation) — never a caller input here (ADR-0153).
  label: writtenBy("matchwire", z.string())
    .nullable()
    .describe(
      "The decline kind, or the evaluation grade (S | A | B); null when the evaluation is ungraded.",
    ),
  // unbounded-string: read mirror of the team's own note columns, bounded at their write boundaries (the decline and evaluation chokes) — never a caller input here (ADR-0153).
  note: writtenBy("company", z.string())
    .nullable()
    .describe("The team's private decline reason or evaluation note."),
  occurredAt: isoDatetimeSchema().describe("Time of this entry (ISO 8601, UTC)."),
});

const proposalItemSchema = z.object({
  id: writtenBy("matchwire", z.string().min(1).max(ITEM_ID_MAX)).describe(
    "Proposed change ID to include in itemIds when applying changes.",
  ),
  kind: z
    .enum(BRIEF_REVISION_KINDS)
    .describe(
      "meet_add — add a sentence to whom to meet; decline_rephrase — rephrase one existing sentence of what makes the team decline (currentText names it); question_add — add a question to confirm at the interview.",
    ),
  // unbounded-string: server-derived OUTPUT read from the stored proposal payload, bounded at the write by BRIEF_REVISION_TEXT_MAX (briefRevisionItemSchema) — never a caller input here (ADR-0153).
  currentText: writtenBy("company", z.string())
    .nullable()
    .describe(
      "For decline_rephrase, the sentence being rephrased as it stands today; null otherwise.",
    ),
  // unbounded-string: server-derived OUTPUT read from the stored proposal payload, bounded at the write by BRIEF_REVISION_TEXT_MAX — never a caller input here (ADR-0153).
  proposedText: writtenBy("company", z.string()).describe(
    "The sentence applying the item would write.",
  ),
  // unbounded-string: server-derived OUTPUT read from the stored proposal payload, bounded at the write by BRIEF_REVISION_RATIONALE_MAX — never a caller input here (ADR-0153).
  rationale: writtenBy("company", z.string()).describe(
    "Why the scan proposes it — the pattern it read in the evidence.",
  ),
  evidence: z.object({
    declineCount: z
      .number()
      .int()
      .nonnegative()
      .describe("Declines supporting this item that are still available."),
    evaluationCount: z
      .number()
      .int()
      .nonnegative()
      .describe("Evaluations supporting this item that are still available."),
    missingCount: z
      .number()
      .int()
      .nonnegative()
      .describe("Number of supporting evaluations or declines that are no longer available."),
    entries: z.array(evidenceEntrySchema).describe("Available evidence, newest first."),
  }),
});

const proposalSchema = z.object({
  proposalId: z.uuid().describe("Proposal ID for applying or dismissing the proposed changes."),
  briefVersion: z
    .number()
    .int()
    .nonnegative()
    .describe("The brief version the proposal was generated against."),
  briefMoved: z
    .boolean()
    .describe(
      "true when the brief has moved past briefVersion since generation: applying refuses brief_moved and the next scan re-proposes; dismissal stays open.",
    ),
  generatedAt: isoDatetimeSchema().describe("When the scan generated it (ISO 8601, UTC)."),
  impact: z
    .object({
      total: z.number().int().nonnegative(),
      positive: z.number().int().nonnegative(),
      even: z.number().int().nonnegative(),
      weak: z.number().int().nonnegative(),
    })
    .describe(
      "The job's judged candidate pairs and their CURRENT fit readings — how many judgments applying the proposal would send back for re-judgment; never a predicted movement.",
    ),
  items: z.array(proposalItemSchema).describe("The proposed edits, in the scan's order."),
});

export const getJobBriefRevisionProposalTool = defineTool({
  kind: "read",
  name: "get_job_brief_revision_proposal",
  scope: "brief",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Get a job's pending brief-revision proposal",
  description:
    "Read the pending revision of a private job brief or null. Review evidence from decline " +
    "reasons and evaluation notes and how many assessments would run again. Candidates never " +
    "see it. Use apply_job_brief_revision_proposal for chosen items or " +
    "dismiss_job_brief_revision_proposal to close it.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
  },
  outputSchema: {
    jobId: z.uuid().describe("ID of the job this result concerns."),
    proposal: proposalSchema
      .nullable()
      .describe("The pending proposal, or null when the job has none pending."),
  },
  async handler({ jobId }, ctx) {
    // Visibility first (same read path + message as get_job_brief): the
    // choke's null is deliberately ambiguous (no proposal / invisible job).
    await requireVisibleJobPosting(ctx, jobId);
    const viewer = employerViewer(ctx.viewer);
    const proposal = await getBriefRevisionProposal(ctx.db, viewer, jobId);
    // The choke falls back to the latest DECIDED row when nothing is pending;
    // the screen shows pending only, and so does this.
    if (proposal === null || proposal.status !== "pending") return { jobId, proposal: null };
    const refs = [...new Set(proposal.payload.items.flatMap((item) => item.evidenceRefs))];
    const [briefRecord, entries, impact] = await Promise.all([
      getJobBriefRecord(ctx.db, viewer, jobId),
      resolveBriefRevisionEvidence(ctx.db, viewer, { jobId, ids: refs }),
      countJobFitReadings(ctx.db, viewer, jobId),
    ]);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    return {
      jobId,
      proposal: {
        proposalId: proposal.id,
        briefVersion: proposal.briefVersion,
        briefMoved: briefRecord === null || briefRecord.version !== proposal.briefVersion,
        generatedAt: proposal.generatedAt.toISOString(),
        impact,
        items: proposal.payload.items.map((item) => {
          // Keep the resolver's order and the last row if both sources share an ID.
          const itemRefs = new Set(item.evidenceRefs);
          const resolved = entries.filter(
            (entry) => itemRefs.has(entry.id) && byId.get(entry.id) === entry,
          );
          return {
            id: item.id,
            kind: item.kind,
            currentText: item.currentText,
            proposedText: item.proposedText,
            rationale: item.rationale,
            evidence: {
              declineCount: resolved.filter((entry) => entry.source === "decline").length,
              evaluationCount: resolved.filter((entry) => entry.source === "evaluation").length,
              missingCount: item.evidenceRefs.length - resolved.length,
              entries: resolved.map((entry) => ({
                id: entry.id,
                source: entry.source,
                label: entry.source === "decline" ? entry.kind : entry.grade,
                note: entry.note,
                occurredAt: entry.occurredAt.toISOString(),
              })),
            },
          };
        }),
      },
    };
  },
});

/**
 * The decision tools' shared catch arm. `job_not_found` is normally
 * unreachable (visibility resolved first) — if the race path ever opens, the
 * surface stays byte-identical to the read path's stable message.
 * `proposal_not_found` folds another job's, another organization's, an
 * already-decided and a garbage id into ONE not_found; `brief_moved` and
 * `items_empty` pass through as refused/<reason>; the lint gate
 * (`JobBriefProhibitedError`) and `job_closed` ride their existing arms.
 */
function rethrowDecisionRefusal(error: unknown): never {
  if (error instanceof BriefRevisionRefusedError) {
    throw new ToolRefusedError(
      error.reason === "job_not_found" ? NO_SUCH_JOB_MESSAGE : error.message,
      toolErrorPayloadFromDbError(error),
      error.reason === "job_not_found"
        ? { key: "not_found", values: { resource: "job_posting" } }
        : undefined,
    );
  }
  rethrowJobRefusal(error);
}

const actorInput = z.uuid().describe(MEMBER_PERSON_ID);

export const applyJobBriefRevisionProposalTool = defineTool({
  kind: "write",
  name: "apply_job_brief_revision_proposal",
  scope: "brief",
  realm: "employer",
  subject: { field: "actorPersonId", binding: "ifBoundElseMember" },
  title: "Apply items of a job's brief-revision proposal",
  description:
    "Apply selected items from get_job_brief_revision_proposal to the private brief as one " +
    "version. Only stored items are used. This marks the proposal applied and queues new " +
    "candidate assessments. Candidates never see the brief. Choose at least one valid item " +
    "and omit prohibited criteria. Closed or filled jobs cannot change. If the brief moved, " +
    "dismiss or wait for a new proposal. Read back with get_job_brief.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    // NOT idempotent: the second call finds no pending proposal and refuses.
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    actorPersonId: actorInput,
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    proposalId: z
      .uuid()
      .describe("Proposal ID from get_job_brief_revision_proposal proposal.proposalId."),
    itemIds: z
      .array(z.string().min(1).max(ITEM_ID_MAX))
      .min(1)
      .describe(
        "Change IDs from get_job_brief_revision_proposal proposal.items[].id. Omitted changes remain unapplied.",
      ),
  },
  outputSchema: {
    jobId: z.uuid().describe("ID of the job this result concerns."),
    proposalId: z.uuid().describe("ID of the revision proposal you decided."),
    briefVersion: z.number().int().nonnegative().describe("The brief version applying created."),
    appliedItemIds: z
      .array(writtenBy("matchwire", z.string().min(1).max(ITEM_ID_MAX)))
      .describe("IDs of the changes applied."),
  },
  async handler(input, ctx) {
    await requireVisibleJobPosting(ctx, input.jobId);
    try {
      const applied = await approveBriefRevisionProposal(ctx.db, employerViewer(ctx.viewer), {
        jobId: input.jobId,
        proposalId: input.proposalId,
        itemIds: input.itemIds,
      });
      return {
        jobId: input.jobId,
        proposalId: input.proposalId,
        briefVersion: applied.version,
        appliedItemIds: applied.appliedItemIds,
      };
    } catch (error) {
      rethrowDecisionRefusal(error);
    }
  },
});

export const dismissJobBriefRevisionProposalTool = defineTool({
  kind: "write",
  name: "dismiss_job_brief_revision_proposal",
  scope: "brief",
  realm: "employer",
  subject: { field: "actorPersonId", binding: "ifBoundElseMember" },
  title: "Dismiss a job's brief-revision proposal",
  description:
    "Dismiss the job's pending brief-revision proposal: the brief stays as it is, the " +
    "proposal is recorded as dismissed, and the evidence it was " +
    "drawn from does not raise the same proposal again. No notification is sent. Refuses " +
    "not_found for a proposal that is not this job's pending one.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    // NOT idempotent: the second call finds no pending proposal and refuses.
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    actorPersonId: actorInput,
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    proposalId: z
      .uuid()
      .describe("Proposal ID from get_job_brief_revision_proposal proposal.proposalId."),
  },
  outputSchema: {
    jobId: z.uuid().describe("ID of the job this result concerns."),
    proposalId: z.uuid().describe("ID of the revision proposal you decided."),
    decidedAt: isoDatetimeSchema().describe("When the dismissal was recorded (ISO 8601, UTC)."),
  },
  async handler(input, ctx) {
    await requireVisibleJobPosting(ctx, input.jobId);
    try {
      const dismissed = await dismissBriefRevisionProposal(ctx.db, employerViewer(ctx.viewer), {
        jobId: input.jobId,
        proposalId: input.proposalId,
      });
      if (dismissed.decidedAt === null) {
        // Unreachable after a committed decision — the non-leaky internal error.
        throw new Error(
          `dismiss_job_brief_revision_proposal: undecided row for ${input.proposalId}`,
        );
      }
      return {
        jobId: input.jobId,
        proposalId: input.proposalId,
        decidedAt: dismissed.decidedAt.toISOString(),
      };
    } catch (error) {
      rethrowDecisionRefusal(error);
    }
  },
});
