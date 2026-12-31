import type {
  DisclosureContext,
  JobExternalPublicationMode,
  JobExternalPublicationPolicyVersion,
} from "@matchwire/schema";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { type JobPostingViewer, jobStaffVisibilitySql } from "./job-visibility";
import { jobExternalPublications as permission, jobs } from "./schema";
import type { AnyDb, Transaction } from "./transaction";

export interface JobExternalPublicationRecord {
  jobId: string;
  organizationId: string;
  mode: JobExternalPublicationMode;
  version: number;
  policyVersion: JobExternalPublicationPolicyVersion | null;
  originalPublishedAt: string | null;
  firstPublishedAt: string | null;
  contentUpdatedAt: string | null;
  validThrough: string | null;
  stopReason: "withdrawn" | null;
  permissionStatus: "not-permitted" | "permitted" | "expired";
  evaluatedAt: string;
}

/** Module-local test seam; not exported from the DB package. The clock is always DB statement time. */
export function permissionStatusSql(mode: SQL, stopReason: SQL, validThrough: SQL) {
  return sql<JobExternalPublicationRecord["permissionStatus"]>`CASE
    WHEN coalesce(${mode}, 'market-only') = 'market-only' OR ${stopReason} = 'withdrawn'
      THEN 'not-permitted'
    WHEN ${validThrough} <= statement_timestamp() THEN 'expired'
    ELSE 'permitted' END`;
}

// Project before the driver's Date decoding to preserve PostgreSQL microseconds.
function utcInstant(value: SQL) {
  return sql<string | null>`to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/**
 * Trusted server context, like the existing posting reader; no credential or write-scope gate.
 * One SELECT uses existing staff visibility and statement time. READ COMMITTED sees prior
 * commits; a supplied REPEATABLE READ transaction may retain older facts. evaluatedAt is
 * neither transaction-start nor response/commit time. This does not certify public readiness.
 */
export async function getJobExternalPublication(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  viewer: Extract<JobPostingViewer, { side: "staff" }>,
  jobId: string,
): Promise<JobExternalPublicationRecord | null> {
  if (context == null || viewer.side !== "staff") {
    throw new Error("a staff publication read must state its organization and staff viewer");
  }
  if (!UUID_PATTERN.test(jobId)) return null;
  const [record] = await db
    .select({
      jobId: jobs.id,
      organizationId: jobs.organizationId,
      mode: sql<JobExternalPublicationMode>`coalesce(${permission.mode}, 'market-only')`,
      version: sql<number>`coalesce(${permission.version}, 0)`,
      policyVersion: sql<JobExternalPublicationPolicyVersion | null>`${permission.policyVersion}`,
      originalPublishedAt: utcInstant(sql`${permission.originalPublishedAt}`),
      firstPublishedAt: utcInstant(sql`${permission.firstPublishedAt}`),
      contentUpdatedAt: utcInstant(sql`${permission.contentUpdatedAt}`),
      validThrough: utcInstant(sql`${permission.validThrough}`),
      stopReason: permission.stopReason,
      permissionStatus: permissionStatusSql(
        sql`${permission.mode}`,
        sql`${permission.stopReason}`,
        sql`${permission.validThrough}`,
      ),
      evaluatedAt: sql<string>`${utcInstant(sql`statement_timestamp()`)}`,
    })
    .from(jobs)
    .leftJoin(
      permission,
      and(eq(permission.jobId, jobs.id), eq(permission.organizationId, jobs.organizationId)),
    )
    .where(
      and(
        eq(jobs.id, jobId),
        eq(jobs.organizationId, context.organizationId),
        jobStaffVisibilitySql(viewer),
      ),
    );
  return record ?? null;
}
