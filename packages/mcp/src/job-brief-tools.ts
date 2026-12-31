import { getJobBriefRecord, saveJobBrief } from "@matchwire/db";
import { jobBriefInputSchema, jobBriefSchema } from "@matchwire/schema";
import { z } from "zod";
import { employerViewer } from "./employer-viewer";
import { requireVisibleJobPosting } from "./job-posting-tools";
import { rethrowJobRefusal } from "./org-brief-defaults-tools";
import { defineTool, NO_SUBJECT } from "./tool";

/**
 * Job-brief MCP tools expose the private per-job brief (whom to meet, whom to decline, actual salary latitude,
 * and what to emphasize when approaching candidates) over the same `@matchwire/db`
 * choke points (`getJobBriefRecord` / `saveJobBrief`, ADR-0101) as the tell editing surface — nothing here touches
 * `job_briefs` directly.
 *
 * - The brief's only reader is the organization's agent: never published, never matched, never candidate-visible. The
 *   boundary is structural — a separate table, a separate `brief` scope category (deliberately not `posting`:
 *   a `posting:read` credential must not be a master key to the private brief), and a sweep test pinning that no
 *   other tool's wire contract carries the four brief fields.
 * - Both tools resolve job visibility through the posting read path first, so an invisible job (nonexistent,
 *   cross-organization, garbage id) refuses with the byte-identical `not_found` message — no existence oracle.
 * - `save_job_brief` is decided by the credential alone like the other posting-maintenance writes: the brief
 *   is a private, never-published document, and a draft job is structurally invisible.
 * - Both tools return the brief's `version`. `save_job_brief` takes it back as an optional
 *   `expectedVersion` — the `save_company_profile` stance: a brief that moved since that read refuses
 *   `brief_moved` with nothing written; omitted, the save replaces whatever is current as before.
 */

const versionOutput = z
  .number()
  .int()
  .nonnegative()
  .describe(
    "The brief's version; 0 when nothing has been saved for this job yet. It counts changes to the " +
      "brief as the agent applies it, so an organization-wide default adopted or overridden for this " +
      "job moves it too.",
  );

export const getJobBriefTool = defineTool({
  kind: "read",
  name: "get_job_brief",
  scope: "brief",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Get a job's private brief",
  description:
    "Read the PRIVATE per-job brief the hiring team keeps for its agent: whom to meet, " +
    "what makes them decline, the real salary latitude beyond the advertised range, and " +
    "what to emphasise about this job. This is the organization's own judgment material. It is " +
    "never published, never matched, and never shown to candidates. null means no brief has been " +
    "written yet: fill it in with save_job_brief. " +
    "Pass the returned version to save_job_brief as expectedVersion to edit what you read.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
  },
  outputSchema: {
    jobId: z.uuid().describe("ID of the job this result concerns."),
    brief: jobBriefSchema
      .nullable()
      .describe("The stored brief, or null when nothing has been saved for this job yet."),
    version: versionOutput,
  },
  async handler({ jobId }, ctx) {
    // Visibility first (same read path + message as get_job_posting): the
    // choke point's null is deliberately ambiguous (no brief / invisible
    // job), so the tool resolves the job before reading the brief.
    await requireVisibleJobPosting(ctx, jobId);
    // The brief and its version come from ONE read, so the pair never
    // straddles a save that committed between two reads.
    const record = await getJobBriefRecord(ctx.db, employerViewer(ctx.viewer), jobId);
    return { jobId, brief: record?.brief ?? null, version: record?.version ?? 0 };
  },
});

export const saveJobBriefTool = defineTool({
  kind: "write",
  name: "save_job_brief",
  scope: "brief",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Save a job's private brief",
  description:
    "Replace the PRIVATE per-job brief (whole-document semantics: omitted or blank fields " +
    "become empty). It stays inside the organization: never published, never matched, " +
    "never shown to candidates. " +
    "A filled or closed job refuses (job_closed): reopen hiring, or publish again if it was " +
    "unpublished after a hire. A deterministic " +
    "save-time lint refuses criteria that must not be used (protected attributes and proxies: " +
    "age, gender, nationality, health, and the like): " +
    "rephrase as aptitude, ability, experience, and working conditions. Pass the " +
    "version you read (get_job_brief) as expectedVersion: if the brief changed since, the " +
    "save refuses brief_moved with nothing written, so re-read and apply your change again. " +
    "Omitted, the save replaces the current brief.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    brief: jobBriefInputSchema,
    expectedVersion: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        "The version you read (get_job_brief; 0 when no brief existed); a different current version refuses brief_moved. Optional — omitted, the save replaces the current brief.",
      ),
  },
  outputSchema: {
    jobId: z.uuid().describe("ID of the job this result concerns."),
    brief: jobBriefSchema.describe("The saved brief, read back from the store."),
    version: versionOutput.describe("The brief's version after this save."),
  },
  async handler(input, ctx) {
    // Visibility resolves organization-scoped exactly as the read path does.
    await requireVisibleJobPosting(ctx, input.jobId);
    try {
      await saveJobBrief(ctx.db, employerViewer(ctx.viewer), input);
    } catch (error) {
      rethrowJobRefusal(error);
    }
    const saved = await getJobBriefRecord(ctx.db, employerViewer(ctx.viewer), input.jobId);
    if (saved === null) {
      // Unreachable after a committed upsert — surface as the non-leaky internal error.
      throw new Error(`save_job_brief: brief missing after save for job ${input.jobId}`);
    }
    return { jobId: input.jobId, brief: saved.brief, version: saved.version };
  },
});
