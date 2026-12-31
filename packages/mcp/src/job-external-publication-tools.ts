import {
  getJobExternalPublication,
  getJobPosting,
  grantJobExternalPublication,
  JobExternalPublicationAuthorityError,
  JobExternalPublicationConflictError,
  type JobExternalPublicationRecord,
  JobExternalPublicationRefusedError,
  type JobExternalPublicationWriteResult,
  type JobPostingRecord,
  withdrawJobExternalPublication,
} from "@matchwire/db";
import {
  JOB_EXTERNAL_PUBLICATION_POLICY_VERSION,
  isoDatetimeSchema,
  jobExternalPublicationModeSchema,
  jobExternalPublicationPermissionVersionSchema,
  jobExternalPublicationPolicyVersionSchema,
  jobExternalPublicationPostingVersionSchema,
  jobExternalPublicationReadiness,
  jobExternalPublicationReadinessSchema,
  publicWebOrigin,
  publicJobPath,
  writtenBy,
} from "@matchwire/schema";
import { z } from "zod";
import { employerViewer } from "./employer-viewer";
import { jobExternalPublicationReference } from "./job-external-publication-reference";
import { noSuchJobRefusal, requireVisibleJobPosting, staffJobViewer } from "./job-posting-tools";
import { defineTool, NO_SUBJECT, type ToolContext, ToolRefusedError } from "./tool";
import { toolErrorPayloadFromDbError } from "./tool-error";

/**
 * The internet-listing tools mirror the internet-listing section of the
 * employer app's job brief tab over the SAME `@matchwire/db` choke points
 * (`getJobExternalPublication`, `grantJobExternalPublication`,
 * `withdrawJobExternalPublication`, ADR-0082) — nothing here reads or writes
 * `job_external_publications` or its history directly, and no handler judges
 * readiness or authority itself: the choke re-verifies the credential inside
 * its own transaction (`job-external-publication-authority.ts`) and the
 * readiness module judges the content at read time. This layer builds the
 * reference from the credential (`job-external-publication-reference.ts`),
 * fills the server-owned policy version, and maps the typed errors to the
 * stable refusal vocabulary.
 *
 * Product canon §5: the connected staff member's agent can do exactly what
 * the staff member can do in the UI, under the connection's scopes. Both
 * see the same public URL.
 */

/**
 * The stored permission as the staff reader projects it — one shape for the
 * read and for both writes' `permission`, so an agent's next
 * `expectedPermissionVersion` is always the version it just saw.
 */
const permissionOutputSchema = z.strictObject({
  jobId: z.uuid().describe("ID of the job this result concerns."),
  mode: jobExternalPublicationModeSchema.describe(
    '"indexable" = the employer permits the internet listing; "market-only" = not permitted (the default of every job).',
  ),
  version: jobExternalPublicationPermissionVersionSchema.describe(
    "The permission's own version — pass as expectedPermissionVersion on the next write.",
  ),
  permissionStatus: z
    .enum(["not-permitted", "permitted", "expired"])
    .describe(
      '"permitted" = mode indexable and validThrough still ahead; "expired" = permitted but validThrough passed (renew the deadline to list again); "not-permitted" otherwise.',
    ),
  policyVersion: jobExternalPublicationPolicyVersionSchema
    .nullable()
    .describe(
      "The disclosure policy version the permission was granted under; null until granted.",
    ),
  originalPublishedAt: isoDatetimeSchema()
    .nullable()
    .describe(
      "The employer's stated original listing date (ISO 8601, UTC); retained across renewals.",
    ),
  validThrough: isoDatetimeSchema()
    .nullable()
    .describe(
      "The application deadline the employer stated (ISO 8601, UTC); the listing expires at this instant.",
    ),
  firstPublishedAt: isoDatetimeSchema()
    .nullable()
    .describe(
      "When the public face first went live (ISO 8601, UTC); null until the first delivery.",
    ),
  contentUpdatedAt: isoDatetimeSchema()
    .nullable()
    .describe(
      "When the public face last reflected a content change (ISO 8601, UTC); null until the first delivery.",
    ),
  stopReason: z
    .enum(["withdrawn"])
    .nullable()
    .describe('"withdrawn" after withdraw_job_external_publication; null otherwise.'),
  evaluatedAt: isoDatetimeSchema().describe(
    "When the publication permission was checked (ISO 8601, UTC).",
  ),
});

function permissionOutput(record: JobExternalPublicationRecord) {
  return {
    jobId: record.jobId,
    mode: record.mode,
    version: record.version,
    permissionStatus: record.permissionStatus,
    policyVersion: record.policyVersion,
    originalPublishedAt: record.originalPublishedAt,
    validThrough: record.validThrough,
    firstPublishedAt: record.firstPublishedAt,
    contentUpdatedAt: record.contentUpdatedAt,
    stopReason: record.stopReason,
    evaluatedAt: record.evaluatedAt,
  };
}

const writeOutputSchema = {
  changed: z
    .boolean()
    .describe(
      "False if permission already matched the request, leaving the version and history unchanged.",
    ),
  permission: permissionOutputSchema,
};

function writeOutput(result: JobExternalPublicationWriteResult) {
  return { changed: result.changed, permission: permissionOutput(result.permission) };
}

/**
 * The public page's URL for one job — absolute when the web origin is
 * configured (`MW_PUBLIC_WEB_URL`), app-relative otherwise. The PATH is the
 * one `publicJobPath` builds for the web too, so the string the agent reads
 * and the string the staff member sees cannot drift.
 */
function publicJobUrlFor(ctx: ToolContext, jobId: string): string {
  const path = publicJobPath(jobId);
  return (publicWebOrigin(ctx.publicWebUrl) ?? "") + path;
}

/**
 * The choke's typed errors → the stable refusal vocabulary. `job_not_found`
 * is folded into the read path's byte-identical not_found (an invisible job
 * and an unbound key answer the same way); the rest pass through
 * `toolErrorPayloadFromDbError`.
 */
function refuseExternalPublicationErrors(error: unknown): never {
  if (error instanceof JobExternalPublicationRefusedError && error.reason === "job_not_found") {
    throw noSuchJobRefusal();
  }
  if (
    error instanceof JobExternalPublicationRefusedError ||
    error instanceof JobExternalPublicationConflictError ||
    error instanceof JobExternalPublicationAuthorityError
  ) {
    throw new ToolRefusedError(error.message, toolErrorPayloadFromDbError(error));
  }
  throw error;
}

/** The gated posting read every verb starts from — the one stable not_found for an invisible job. */
async function visibleJobPosting(ctx: ToolContext, jobId: string): Promise<JobPostingRecord> {
  const record = await getJobPosting(
    ctx.db,
    employerViewer(ctx.viewer),
    staffJobViewer(ctx),
    jobId,
  );
  if (record === null) throw noSuchJobRefusal();
  return record;
}

const SEPARATE_PERMISSION_SENTENCE =
  "This is separate from publish_job_posting. Once ready, search engines and unregistered " +
  "visitors can see the job.";

const VERSION_AXES_SENTENCE =
  "Use the version from get_job_external_publication as expectedPermissionVersion and the version from " +
  "get_job_posting as expectedPostingVersion. A stale value refuses with a version conflict naming the " +
  "axis (permission or posting) with the expected and latest versions; re-read and retry.";

export const getJobExternalPublicationTool = defineTool({
  kind: "read",
  name: "get_job_external_publication",
  scope: "posting",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Read a job posting's internet listing",
  description:
    "Check whether a job can appear on the public internet, even before publication. Review " +
    "permission, versions, readiness, listing dates and URL. Public visibility requires " +
    "market publication, permissionStatus permitted and readiness.ready true. Check the " +
    "recruiting entity's name, address and contact, duties, workplace, pay and Japan " +
    "location requirement. Fix missing items with update_job_posting.",
  annotations: {
    readOnlyHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
  },
  outputSchema: {
    permission: permissionOutputSchema,
    readiness: jobExternalPublicationReadinessSchema,
    postingVersion: jobExternalPublicationPostingVersionSchema
      .or(z.literal(0))
      .describe(
        "Current job posting version. Pass as expectedPostingVersion when granting permission.",
      ),
    publishedAt: isoDatetimeSchema()
      .nullable()
      .describe(
        "Publication time in the marketplace. Null for a draft. Publish before granting permission.",
      ),
    // unbounded-string: output — built by the server from the configured web origin and the job id, never caller input (ADR-0153).
    publicUrl: writtenBy("matchwire", z.string()).describe(
      "The public page's URL — absolute when the deployment states its public web origin, app-relative otherwise. The page answers only while the listing is live.",
    ),
  },
  async handler(input, ctx) {
    const posting = await visibleJobPosting(ctx, input.jobId);
    const permission = await getJobExternalPublication(
      ctx.db,
      employerViewer(ctx.viewer),
      { side: "staff", personId: ctx.credential.personId },
      input.jobId,
    );
    // The permission read shares the posting read's visibility predicate, so
    // a null here is the same invisible job — one stable answer, no oracle.
    if (permission === null) throw noSuchJobRefusal();
    return {
      permission: permissionOutput(permission),
      readiness: jobExternalPublicationReadiness(posting.posting),
      postingVersion: posting.version,
      publishedAt: posting.publishedAt === null ? null : posting.publishedAt.toISOString(),
      publicUrl: publicJobUrlFor(ctx, input.jobId),
    };
  },
});

export const grantJobExternalPublicationTool = defineTool({
  kind: "write",
  name: "grant_job_external_publication",
  scope: "posting",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Permit a job posting's internet listing",
  description:
    "Allow a market-published job to appear on the internet. A bound staff member is " +
    "required. " +
    SEPARATE_PERMISSION_SENTENCE +
    " Check get_job_external_publication before and after. Permission can be saved before " +
    "update_job_posting completes the disclosures. Supply the employer's original listing " +
    "date and application deadline separately from market publication time. Keep " +
    "originalPublishedAt unchanged on renewal and update validThrough. Identical grants " +
    "change nothing. " +
    VERSION_AXES_SENTENCE,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    expectedPermissionVersion: jobExternalPublicationPermissionVersionSchema.describe(
      "The permission version you loaded (0 for a job never granted).",
    ),
    expectedPostingVersion: jobExternalPublicationPostingVersionSchema.describe(
      "The posting version you loaded — the content the permission is granted for.",
    ),
    originalPublishedAt: isoDatetimeSchema({ offset: true }).describe(
      "The employer's original listing date of this role (ISO 8601 with offset); must be in the past and, once stored, unchanged.",
    ),
    validThrough: isoDatetimeSchema({ offset: true }).describe(
      "The application deadline (ISO 8601 with offset); must be in the future. The listing expires at this instant.",
    ),
  },
  outputSchema: writeOutputSchema,
  async handler(input, ctx) {
    await requireVisibleJobPosting(ctx, input.jobId);
    const reference = jobExternalPublicationReference(ctx);
    let result: JobExternalPublicationWriteResult;
    try {
      result = await grantJobExternalPublication(
        ctx.db,
        reference,
        {
          ...input,
          // The disclosure policy the server judges under — never a caller input.
          policyVersion: JOB_EXTERNAL_PUBLICATION_POLICY_VERSION,
        },
        ctx.activity?.operation,
      );
    } catch (error) {
      refuseExternalPublicationErrors(error);
    }
    return writeOutput(result);
  },
});

export const withdrawJobExternalPublicationTool = defineTool({
  kind: "write",
  name: "withdraw_job_external_publication",
  scope: "posting",
  realm: "employer",
  subject: NO_SUBJECT,
  title: "Withdraw a job posting's internet listing",
  description:
    "Withdraw the internet listing of a job posting. The same act as the employer app's " +
    "withdraw-listing confirmation, attributed to this " +
    "credential; an organization's key bound to no person is answered not_found. Market " +
    "publication continues: signed-in candidates keep seeing the posting and matching is " +
    "untouched. Copies on search engines and other sites are not removed at once. Use the " +
    "version from get_job_external_publication as " +
    "expectedPermissionVersion. A stale value refuses (version conflict); re-read and retry. " +
    "Withdrawing a permission that is not granted is a no-op (changed: false). Listing again is " +
    "a new " +
    "grant_job_external_publication with the stored originalPublishedAt.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  inputSchema: {
    jobId: z.uuid().describe("Job ID from list_job_pipelines pipelines[].jobId."),
    expectedPermissionVersion: jobExternalPublicationPermissionVersionSchema.describe(
      "The permission version you loaded.",
    ),
  },
  outputSchema: writeOutputSchema,
  async handler(input, ctx) {
    await requireVisibleJobPosting(ctx, input.jobId);
    const reference = jobExternalPublicationReference(ctx);
    let result: JobExternalPublicationWriteResult;
    try {
      result = await withdrawJobExternalPublication(ctx.db, reference, input);
    } catch (error) {
      refuseExternalPublicationErrors(error);
    }
    return writeOutput(result);
  },
});
