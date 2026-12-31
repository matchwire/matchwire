import { isoDatetimeSchema } from "@matchwire/schema";
import {
  createJobPosting,
  getJobPosting,
  JobPostingNotPublishableError,
  type JobPostingRecord,
  JobPostingRefusedError,
  JobPostingVersionConflictError,
  JobStaffRefusedError,
  listJobPostings,
  publishJobPosting,
  saveJobPosting,
  unpublishJobPosting,
  type JobConditionsStaffViewer,
} from "@matchwire/db";
import {
  type JobPosting,
  type JobPostingInput,
  jobPostingInputSchema,
  jobPostingPublishReadiness,
  jobPostingPublishReadinessSchema,
  jobPostingSchema,
} from "@matchwire/schema";
import { z } from "zod";
import { employerViewer } from "./employer-viewer";
import {
  fillOccupations,
  OCCUPATION_ID_SENTENCE,
  type OccupationNamer,
  occupationNamer,
  readerLocale,
} from "./occupation-display";
import {
  nonEmpty,
  OCCUPATION_ROW_SENTENCE,
  refuseUnknownOccupations,
  resolveOrCreateOccupationInputs,
} from "./occupation-input";
import {
  listCursorInput,
  listLimitInput,
  nextCursorOutput,
  LAST_PAGE_SENTENCE,
  pageFromArray,
} from "./pagination";
import {
  defineTool,
  NO_SUBJECT,
  requiredScopeForTool,
  type ToolContext,
  ToolRefusedError,
} from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * Job-posting MCP tools mirror the web editor over the same `@matchwire/db` choke points
 * (`get/list/create/save/publish/unpublishJobPosting`) — nothing here reads or writes `jobs.posting`,
 * `jobs.published_at`, or `job_versions` directly, and no handler re-checks the statutory gate: ADR-0082 put
 * Employment Security Act Article 5-3 inside the choke points so no transport can forget or fork it; this layer
 * only maps the typed errors to stable, verbatim refusals.
 *
 * - Reads are organization-scoped exactly like the choke points: a nonexistent job and another organization's job refuse
 *   identically (no existence oracle).
 * - Posting maintenance (`create/update_job_posting`, `save_job_brief`) and withdrawal (`unpublish_job_posting`)
 *   are decided by the credential alone: a draft is structurally invisible until publish (zero `chunks`,
 *   ADR-0082), and withdrawing exposure is the safe direction.
 * - `publish_job_posting` is the same act as the publish button on the employer app, under the connection's
 *   scopes alone (product canon §5: UI and MCP have the same scope — the agent inherits the connected staff
 *   member's authority): a draft goes live through the choke point's statutory gate, nothing more.
 *   Re-publishing an already-published posting is a no-op returning the existing timestamp.
 * - Every committed write carries its ids-only `rag:reindex_job` enqueue inside the choke point's own
 *   transaction (ADR-0082): the write and its job commit or roll back together, so nothing here enqueues or
 *   reports enqueue state.
 */

/** Stable refusal for a job the caller cannot see — same text for nonexistent and cross-organization. */
export const NO_SUCH_JOB_MESSAGE = "no such job posting in this organization";

const VERSION_INSTRUCTION =
  "Use the version returned by get_job_posting / list_job_postings as expectedVersion. " +
  "A stale value refuses with a version conflict naming the expected and latest versions; " +
  "re-read and retry.";

const STATUTORY_INSTRUCTION =
  "Publishing is the legally binding act (Japan's Employment Security Act Art. 5-3): the publishReadiness items " +
  "name exactly which statutory disclosure items are still missing. All must be met to publish.";

/**
 * The occupation-resolution sentence both posting writers carry:
 * the employer's agent resolves occupation phrases through the same
 * vocabulary door the candidate side uses, and only what it stores here
 * enters matching — there is no derived occupation on a posting (ADR-0237).
 */
const OCCUPATION_INSTRUCTION =
  "For occupations save { id } from search_occupations or { name } alone to create a new " +
  "entry visible to others after nightly processing. Only saved ids affect matching. " +
  OCCUPATION_ROW_SENTENCE;

/**
 * The posting as the save choke takes it: every `{ name }`-only occupation
 * resolved into a row — a present list stays non-empty after the
 * fold, an absent list stays absent (unclassified).
 */
async function resolveOrCreatePostingOccupations(
  ctx: ToolContext,
  posting: JobPostingInput,
): Promise<JobPosting> {
  const { occupations, ...rest } = posting;
  if (occupations === undefined) return rest;
  return {
    ...rest,
    occupations: nonEmpty(await resolveOrCreateOccupationInputs(ctx, occupations)),
  };
}

/**
 * The staff-side viewer axis of an MCP caller (ADR-0149): the credential's
 * bound person, or nobody (`null`) for an unbound service key — for whom
 * assignee-only jobs are invisible (deny-by-default; a person-bound
 * credential is the sanctioned path to confidential work).
 */
export function staffJobViewer(ctx: ToolContext): JobConditionsStaffViewer {
  return { side: "staff", personId: ctx.credential.personId };
}

/**
 * The ONE stable refusal for a job the caller cannot see, built in one place
 * so every job-keyed refusal on the MCP surface — an invisible job, and the
 * external-publication writes an unbound service key may not attribute — is
 * byte-identical on the wire.
 */
export function noSuchJobRefusal(): ToolRefusedError {
  return new ToolRefusedError(
    NO_SUCH_JOB_MESSAGE,
    { code: "not_found" },
    {
      key: "not_found",
      values: { resource: "job_posting" },
    },
  );
}

export async function requireVisibleJobPosting(ctx: ToolContext, jobId: string): Promise<void> {
  const record = await getJobPosting(
    ctx.db,
    employerViewer(ctx.viewer),
    staffJobViewer(ctx),
    jobId,
  );
  if (record === null) throw noSuchJobRefusal();
}

/**
 * The record shape shared by both read tools contains the stored posting, its
 * version, publication state, and statutory publish readiness — everything
 * an agent needs to edit and publish without a second read.
 */
const postingRecordShape = {
  jobId: z.uuid().describe("ID of the job this result concerns."),
  posting: jobPostingSchema,
  version: z
    .number()
    .int()
    .nonnegative()
    .describe("Current job posting version. Pass as expectedVersion when making changes."),
  publishedAt: isoDatetimeSchema().nullable().describe("Publication time. Null for a draft."),
  updatedAt: isoDatetimeSchema().describe("When the job last changed (ISO 8601, UTC)."),
  publishReadiness: jobPostingPublishReadinessSchema,
};

/** One record on the wire; `name` is the answer's one occupation-name read (the reader's language). */
function postingRecordOutput(record: JobPostingRecord, name: OccupationNamer) {
  return {
    jobId: record.jobId,
    posting: fillOccupations(record.posting, name),
    version: record.version,
    publishedAt: record.publishedAt === null ? null : record.publishedAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    publishReadiness: jobPostingPublishReadiness(record.posting),
  };
}

/**
 * The choke points' typed rejects carry stable, non-leaky messages by
 * construction. The version conflict names expected and latest so the
 * agent re-reads; the statutory reject names the unmet item ids (a public
 * vocabulary, ADR-0082); the closed-seat refusal says only that the
 * job's seat is filled/closed — a fact the caller's organization already sees —
 * surface all three verbatim. The row check's refusal (an occupation number
 * that names no row, ADR-0237) has its one translation in
 * `occupation-input.ts`, shared with the candidate-side writers.
 */
function refusePostingErrors(error: unknown): never {
  if (
    error instanceof JobPostingVersionConflictError ||
    error instanceof JobPostingNotPublishableError ||
    error instanceof JobPostingRefusedError
  ) {
    throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
  }
  refuseUnknownOccupations(error);
}

/**
 * The owner seat's two refusals, said as the seat check says the same facts
 * (`seatRefusal`): the person left the team, or holds the evaluator seat,
 * between that check and the write. The job was not created.
 */
function refuseOwnerSeat(error: unknown): void {
  if (!(error instanceof JobStaffRefusedError)) return;
  if (error.reason !== "not_org_member" && error.reason !== "not_full_staff") return;
  throw new ToolRefusedError(error.message, {
    code: "forbidden",
    reason: error.reason === "not_org_member" ? "subject_not_member" : "seat_restricted",
    details: { requiredScope: requiredScopeForTool({ scope: "posting", kind: "write" }) },
  });
}

export const getJobPostingTool = defineTool({
  kind: "read",
  name: "get_job_posting",
  scope: "posting",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Get a job posting",
  description:
    "Read one company job posting, version, publication state and readiness. " +
    VERSION_INSTRUCTION +
    " " +
    OCCUPATION_ID_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
  },
  outputSchema: postingRecordShape,
  async handler({ jobId }, ctx) {
    const record = await getJobPosting(
      ctx.db,
      employerViewer(ctx.viewer),
      staffJobViewer(ctx),
      jobId,
    );
    if (record === null) throw noSuchJobRefusal();
    const name = await occupationNamer(ctx, await readerLocale(ctx), [record.posting.occupations]);
    return postingRecordOutput(record, name);
  },
});

export const listJobPostingsTool = defineTool({
  kind: "read",
  name: "list_job_postings",
  scope: "posting",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "List the organization's job postings",
  description:
    "List company jobs including drafts by latest update, with version, publication state " +
    "and readiness. Use this to find drafts. " +
    LAST_PAGE_SENTENCE +
    " " +
    VERSION_INSTRUCTION +
    " " +
    OCCUPATION_ID_SENTENCE,
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    limit: listLimitInput,
    cursor: listCursorInput,
  },
  outputSchema: {
    postings: z
      .array(z.strictObject(postingRecordShape))
      .describe("One page of the organization's postings, most recently updated first."),
    nextCursor: nextCursorOutput,
  },
  async handler({ limit, cursor }, ctx) {
    const records = await listJobPostings(ctx.db, employerViewer(ctx.viewer), staffJobViewer(ctx));
    const page = pageFromArray(records, { limit, cursor, cursorKey: (record) => record.jobId });
    const name = await occupationNamer(
      ctx,
      await readerLocale(ctx),
      page.items.map((record) => record.posting.occupations),
    );
    return {
      postings: page.items.map((record) => postingRecordOutput(record, name)),
      nextCursor: page.nextCursor,
    };
  },
});

export const createJobPostingTool = defineTool({
  kind: "write",
  name: "create_job_posting",
  scope: "posting",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Create a job posting",
  description:
    "Create a draft job hidden from matching and search until publish_job_posting. The " +
    "connected staff member becomes an owner and receives job notifications. An unbound " +
    "connection leaves it unassigned. " +
    STATUTORY_INSTRUCTION +
    " " +
    OCCUPATION_INSTRUCTION,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    posting: jobPostingInputSchema,
  },
  outputSchema: {
    jobId: z.uuid().describe("New job ID for reading, editing or publishing the posting."),
    version: z.literal(1).describe("A new job posting starts at version 1."),
    publishReadiness: jobPostingPublishReadinessSchema,
  },
  async handler(input, ctx) {
    const posting = await resolveOrCreatePostingOccupations(ctx, input.posting);
    let jobId: string;
    let version: 1;
    try {
      ({ jobId, version } = await createJobPosting(ctx.db, employerViewer(ctx.viewer), {
        source: "mcp",
        operation: ctx.activity?.operation ?? null,
        personId: ctx.credential.personId,
        ownerPersonId: ctx.credential.personId,
        posting,
      }));
    } catch (error) {
      refuseOwnerSeat(error);
      refusePostingErrors(error);
    }
    return {
      jobId,
      version,
      publishReadiness: jobPostingPublishReadiness(posting),
    };
  },
});

export const updateJobPostingTool = defineTool({
  kind: "write",
  name: "update_job_posting",
  scope: "posting",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Update a job posting",
  description:
    "Replace the entire job posting. Read get_job_posting first. Unpublish before removing " +
    "required disclosures or the change fails and the job stays live. Closed or filled jobs " +
    "cannot change. " +
    VERSION_INSTRUCTION +
    " " +
    OCCUPATION_INSTRUCTION,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    posting: jobPostingInputSchema,
    expectedVersion: z
      .number()
      .int()
      .positive()
      .describe("The version you loaded — optimistic concurrency."),
  },
  outputSchema: {
    jobId: z.uuid().describe("ID of the job this result concerns."),
    version: z.number().int().positive().describe("New version of the job posting."),
    publishReadiness: jobPostingPublishReadinessSchema.describe(
      "Readiness of the SAVED posting — publish without re-reading when ready is true.",
    ),
  },
  async handler(input, ctx) {
    // Visibility resolves organization-scoped exactly as the read path does
    // (one stable not_found for nonexistent / cross-organization / garbage).
    await requireVisibleJobPosting(ctx, input.jobId);
    const posting = await resolveOrCreatePostingOccupations(ctx, input.posting);
    let version: number;
    try {
      ({ version } = await saveJobPosting(ctx.db, employerViewer(ctx.viewer), staffJobViewer(ctx), {
        ...input,
        posting,
        source: "mcp",
        operation: ctx.activity?.operation ?? null,
      }));
    } catch (error) {
      refusePostingErrors(error);
    }
    return {
      jobId: input.jobId,
      version,
      publishReadiness: jobPostingPublishReadiness(posting),
    };
  },
});

export const publishJobPostingTool = defineTool({
  kind: "write",
  name: "publish_job_posting",
  scope: "posting",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Publish a job posting",
  description:
    "Publish a job at its current version. On an unassigned job open to all staff, the " +
    "bound admin or member becomes owner. Repeats change nothing. " +
    STATUTORY_INSTRUCTION +
    " " +
    VERSION_INSTRUCTION,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    expectedVersion: z
      .number()
      .int()
      .positive()
      .describe("The version you loaded — publish does NOT increment it."),
  },
  outputSchema: {
    jobId: z.uuid().describe("ID of the job this result concerns."),
    publishedAt: isoDatetimeSchema().describe(
      "When the posting went (or already was) live (ISO 8601, UTC).",
    ),
  },
  async handler(input, ctx) {
    // Visibility resolves organization-scoped exactly as the read path does
    // (one stable not_found for nonexistent / cross-organization / garbage).
    // No published-job check here: publishing is decided by the credential's
    // scopes alone, the same act as the publish button; the
    // statutory gate is the choke point's (ADR-0082).
    await requireVisibleJobPosting(ctx, input.jobId);
    let publishedAt: Date;
    try {
      // The `job_published` event goes to the credential's subject token,
      // which identifies the acting party this agent works for.
      ({ publishedAt } = await publishJobPosting(
        ctx.db,
        employerViewer(ctx.viewer),
        staffJobViewer(ctx),
        {
          ...input,
          actorToken: ctx.viewer.viewerToken,
          source: "mcp",
          operation: ctx.activity?.operation ?? null,
        },
      ));
    } catch (error) {
      refusePostingErrors(error);
    }
    return { jobId: input.jobId, publishedAt: publishedAt.toISOString() };
  },
});

export const unpublishJobPostingTool = defineTool({
  kind: "write",
  name: "unpublish_job_posting",
  scope: "posting",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Unpublish a job posting",
  description:
    "Take a job posting offline. The posting stays editable as a draft and leaves matching " +
    "as the search index updates. A draft stays unchanged. " +
    VERSION_INSTRUCTION,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    expectedVersion: z
      .number()
      .int()
      .positive()
      .describe("The version you loaded — unpublish does NOT increment it."),
  },
  outputSchema: {
    jobId: z.uuid().describe("ID of the job this result concerns."),
    publishedAt: z.null().describe("Always null — the posting is a draft again."),
  },
  async handler(input, ctx) {
    // The same organization-scoped visibility resolution as update.
    await requireVisibleJobPosting(ctx, input.jobId);
    try {
      await unpublishJobPosting(ctx.db, employerViewer(ctx.viewer), staffJobViewer(ctx), input);
    } catch (error) {
      refusePostingErrors(error);
    }
    return { jobId: input.jobId, publishedAt: null };
  },
});
