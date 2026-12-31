import {
  type GrantJobExternalPublicationInput,
  grantJobExternalPublicationInputSchema,
  JOB_EXTERNAL_PUBLICATION_POLICY_VERSION,
  type WithdrawJobExternalPublicationInput,
  withdrawJobExternalPublicationInputSchema,
} from "@matchwire/schema";
import { and, desc, eq, max, sql } from "drizzle-orm";
import {
  type JobExternalPublicationAuthorityContext,
  type JobExternalPublicationReference,
  withJobExternalPublicationAuthority,
} from "./job-external-publication-authority";
import {
  getJobExternalPublication,
  type JobExternalPublicationRecord,
} from "./job-external-publication-read";
import { announceListing, appendJobPublicationEvent } from "./job-publication-outbox";
import { jobStaffVisibilitySql } from "./job-visibility";
import {
  jobExternalPublicationChanges,
  jobExternalPublications,
  jobs,
  jobVersions,
} from "./schema";
import type { AnyDb, Transaction } from "./transaction";

/**
 * The ONE write choke of `job_external_publications` and
 * `job_external_publication_changes` (ADR-0082): `grantJobExternalPublication`
 * and `withdrawJobExternalPublication`. Every face — the staff UI and the
 * staff's own connected AI — enters through the same seam with a trusted
 * server-side {@link JobExternalPublicationReference}. Admins follow the same checks.
 *
 * Order inside ONE transaction: the authority helper locks person → membership
 * → user → credential (SHARE); this module then locks the organization's
 * visible `jobs` row FOR UPDATE, re-reads the same visibility on a fresh
 * statement (the predicate's assignment/membership subqueries predate a lock
 * wait), locks the permission row, and only then re-asserts credential
 * freshness and judges every date against `clock_timestamp()` — never the
 * transaction start or a caller clock. Refusals and conflicts write nothing.
 * A change bumps the permission version and appends the history row of the
 * SAME version in the same transaction (UNIQUE(job_id, version)); a history
 * failure or an outer rollback returns the permission too.
 *
 * Refusal vocabulary: an invisible, missing or cross-organization job is ONE
 * answer (`job_not_found`); `job_not_published` — grant needs market
 * publication; `invalid_instant` — the original employer date must not be in
 * the future and the expiry must be in the future at DB time;
 * `original_date_changed` — the retained original employer date is never
 * re-specified; `version_ceiling` — int4's last version admits no change
 * (a genuine no-op at the ceiling still passes). Stale expectations are the
 * typed {@link JobExternalPublicationConflictError}.
 *
 * Granting stores permission; readiness is judged on the read side, and the
 * delivery instants are stamped by the publication outbox writer this module
 * calls at the end of each changing transaction (ADR-0234).
 */
export type JobExternalPublicationRefusalReason =
  | "job_not_found"
  | "job_not_published"
  | "invalid_instant"
  | "original_date_changed"
  | "version_ceiling";

export class JobExternalPublicationRefusedError extends Error {
  override name = "JobExternalPublicationRefusedError";
  constructor(
    readonly reason: JobExternalPublicationRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

/** Optimistic-concurrency reject on the permission or the posting version; nothing was written. */
export class JobExternalPublicationConflictError extends Error {
  override name = "JobExternalPublicationConflictError";
  constructor(
    readonly axis: "permission" | "posting",
    readonly expectedVersion: number,
    readonly latestVersion: number,
  ) {
    super(
      `external publication ${axis} version changed elsewhere — expected ${expectedVersion}, latest is ${latestVersion}; reload and retry`,
    );
  }
}

export interface JobExternalPublicationWriteResult {
  /** False when the stored state already equals the request: no version bump, no history row. */
  changed: boolean;
  /** The staff reader's projection after the write, inside the same transaction. */
  permission: JobExternalPublicationRecord;
}

const INT4_MAX = 2147483647;

type Context = JobExternalPublicationAuthorityContext;

async function lockVisibleJob(
  context: Context,
  organizationId: string,
  jobId: string,
): Promise<{ publishedAt: Date | null }> {
  const visible = and(
    eq(jobs.id, jobId),
    eq(jobs.organizationId, organizationId),
    jobStaffVisibilitySql(context.viewer),
  );
  const select = () =>
    context.tx.select({ publishedAt: jobs.publishedAt }).from(jobs).where(visible).limit(1);
  const [locked] = await select().for("update");
  // A wait may have ended on assignments/memberships the first snapshot never saw.
  const [job] = locked === undefined ? [] : await select();
  if (job === undefined) {
    throw new JobExternalPublicationRefusedError(
      "job_not_found",
      `job ${jobId} does not exist for this staff viewer`,
    );
  }
  return job;
}

async function lockPermission(tx: Transaction, jobId: string) {
  const [row] = await tx
    .select({
      mode: jobExternalPublications.mode,
      version: jobExternalPublications.version,
      policyVersion: jobExternalPublications.policyVersion,
      stopReason: jobExternalPublications.stopReason,
    })
    .from(jobExternalPublications)
    .where(eq(jobExternalPublications.jobId, jobId))
    .for("update");
  return row ?? { mode: "market-only" as const, version: 0, policyVersion: null, stopReason: null };
}

/** The permission row and its history row must always pair: exactly one row moved to `version`. */
function assertOneVersion(written: { version: number }[], version: number): void {
  if (written.length !== 1 || written[0]?.version !== version) {
    throw new Error(`external publication write moved ${written.length} rows instead of one`);
  }
}

async function latestPostingVersion(tx: Transaction, jobId: string): Promise<number> {
  const [row] = await tx
    .select({ latest: max(jobVersions.version) })
    .from(jobVersions)
    .where(eq(jobVersions.jobId, jobId));
  return row?.latest ?? 0;
}

async function appendChange(
  context: Context,
  fact: { jobId: string; organizationId: string; version: number; postingVersion: number },
  operation: "grant" | "withdraw",
): Promise<void> {
  const { attribution } = context;
  await context.tx.insert(jobExternalPublicationChanges).values({
    ...fact,
    policyVersion: JOB_EXTERNAL_PUBLICATION_POLICY_VERSION,
    operation,
    // The column default is transaction-start now(); history records the write instant.
    changedAt: sql`clock_timestamp()`,
    subjectToken: attribution.subjectToken,
    actorKind: attribution.kind,
    credentialId: "credentialId" in attribution ? attribution.credentialId : null,
    clientId: "clientId" in attribution ? attribution.clientId : null,
  });
}

async function project(
  context: Context,
  organizationId: string,
  jobId: string,
  changed: boolean,
): Promise<JobExternalPublicationWriteResult> {
  const permission = await getJobExternalPublication(
    context.tx,
    { organizationId },
    context.viewer,
    jobId,
  );
  if (permission === null) {
    throw new Error(`job ${jobId} vanished inside its own permission write`);
  }
  return { changed, permission };
}

/**
 * Grant indexable permission for one market-published job, or confirm the
 * identical grant as a no-op. `expectedPermissionVersion` and
 * `expectedPostingVersion` both must match; the original employer date is
 * kept from the first grant and must be re-sent unchanged. A re-grant after
 * the posting changed is a new version and a new history row, even with the
 * same dates. The delivery instants move only through the outbox writer.
 */
export async function grantJobExternalPublication(
  db: AnyDb | Transaction,
  reference: JobExternalPublicationReference,
  input: GrantJobExternalPublicationInput,
  operation?: object | null,
): Promise<JobExternalPublicationWriteResult> {
  const parsed = grantJobExternalPublicationInputSchema.parse(input);
  const written = await withJobExternalPublicationAuthority(db, reference, async (context) => {
    const { organizationId } = reference;
    const { tx } = context;
    const job = await lockVisibleJob(context, organizationId, parsed.jobId);
    const current = await lockPermission(tx, parsed.jobId);
    await context.assertFresh();
    if (current.version !== parsed.expectedPermissionVersion) {
      throw new JobExternalPublicationConflictError(
        "permission",
        parsed.expectedPermissionVersion,
        current.version,
      );
    }
    const postingVersion = await latestPostingVersion(tx, parsed.jobId);
    if (postingVersion !== parsed.expectedPostingVersion) {
      throw new JobExternalPublicationConflictError(
        "posting",
        parsed.expectedPostingVersion,
        postingVersion,
      );
    }
    if (job.publishedAt === null) {
      throw new JobExternalPublicationRefusedError(
        "job_not_published",
        "external publication needs a market-published job",
      );
    }
    // One DB clock read after every wait; instants compare at timestamptz precision.
    const [dates] = (
      await tx.execute<{
        originalPast: boolean;
        validFuture: boolean;
        originalRetained: boolean;
        validSame: boolean;
      }>(sql`WITH t AS (SELECT clock_timestamp() AS now)
        SELECT
          ${parsed.originalPublishedAt}::timestamptz <= t.now AS "originalPast",
          ${parsed.validThrough}::timestamptz > t.now AS "validFuture",
          coalesce(
            ${jobExternalPublications.originalPublishedAt} IS NULL
              OR ${jobExternalPublications.originalPublishedAt} = ${parsed.originalPublishedAt}::timestamptz,
            true) AS "originalRetained",
          coalesce(${jobExternalPublications.validThrough} = ${parsed.validThrough}::timestamptz, false) AS "validSame"
        FROM t LEFT JOIN ${jobExternalPublications} ON ${jobExternalPublications.jobId} = ${parsed.jobId}`)
    ).rows;
    const hasInvalidInstant = dates === undefined || !dates.originalPast || !dates.validFuture;
    if (hasInvalidInstant) {
      throw new JobExternalPublicationRefusedError(
        "invalid_instant",
        "the original employer date must not be in the future and the expiry must be in the future",
      );
    }
    if (!dates.originalRetained) {
      throw new JobExternalPublicationRefusedError(
        "original_date_changed",
        "the original employer publication date is kept from the first grant",
      );
    }
    const [lastGrant] = await tx
      .select({ postingVersion: jobExternalPublicationChanges.postingVersion })
      .from(jobExternalPublicationChanges)
      .where(
        and(
          eq(jobExternalPublicationChanges.jobId, parsed.jobId),
          eq(jobExternalPublicationChanges.operation, "grant"),
        ),
      )
      .orderBy(desc(jobExternalPublicationChanges.version))
      .limit(1);
    const isIdenticalGrant =
      current.mode === "indexable" &&
      current.stopReason === null &&
      current.policyVersion === parsed.policyVersion &&
      dates.validSame &&
      lastGrant?.postingVersion === postingVersion;
    if (isIdenticalGrant) {
      return {
        result: await project(context, organizationId, parsed.jobId, false),
        event: null,
        viewer: context.viewer,
      };
    }
    if (current.version >= INT4_MAX) {
      throw new JobExternalPublicationRefusedError(
        "version_ceiling",
        "the permission version cannot grow past the SQL integer ceiling",
      );
    }
    const version = current.version + 1;
    const written = await tx
      .insert(jobExternalPublications)
      .values({
        jobId: parsed.jobId,
        organizationId,
        mode: "indexable",
        version,
        policyVersion: parsed.policyVersion,
        originalPublishedAt: sql`${parsed.originalPublishedAt}::timestamptz`,
        validThrough: sql`${parsed.validThrough}::timestamptz`,
      })
      .onConflictDoUpdate({
        target: jobExternalPublications.jobId,
        set: {
          mode: "indexable",
          version,
          policyVersion: parsed.policyVersion,
          originalPublishedAt: sql`coalesce(${jobExternalPublications.originalPublishedAt}, ${parsed.originalPublishedAt}::timestamptz)`,
          validThrough: sql`${parsed.validThrough}::timestamptz`,
          stopReason: null,
        },
        where: eq(jobExternalPublications.version, current.version),
      })
      .returning({ version: jobExternalPublications.version });
    assertOneVersion(written, version);
    await appendChange(
      context,
      { jobId: parsed.jobId, organizationId, version, postingVersion },
      "grant",
    );
    // Permission is an input of the public judgement: one outbox event in
    // this transaction (ADR-0234) — the first grant announces the URL.
    const event = await appendJobPublicationEvent(tx, {
      jobId: parsed.jobId,
      organizationId,
    });
    return {
      result: await project(context, organizationId, parsed.jobId, true),
      event,
      viewer: context.viewer,
    };
  });
  announceListing(db, written.event, written.viewer, {
    source: reference.kind === "ui" ? "ui" : "mcp",
    operation,
  });
  return written.result;
}

/**
 * Withdraw external permission at `expectedPermissionVersion`. Only the
 * permission version is compared: a changed posting, an unpublished job or a
 * reached expiry never prevents a withdrawal. Withdrawing an unpermitted or
 * already-withdrawn job at its current version is a no-op that creates no
 * row. The original date, expiry, policy and delivery instants are retained
 * so a later re-grant keeps the employer's history.
 */
export async function withdrawJobExternalPublication(
  db: AnyDb | Transaction,
  reference: JobExternalPublicationReference,
  input: WithdrawJobExternalPublicationInput,
): Promise<JobExternalPublicationWriteResult> {
  const parsed = withdrawJobExternalPublicationInputSchema.parse(input);
  return withJobExternalPublicationAuthority(db, reference, async (context) => {
    const { organizationId } = reference;
    const { tx } = context;
    await lockVisibleJob(context, organizationId, parsed.jobId);
    const current = await lockPermission(tx, parsed.jobId);
    await context.assertFresh();
    if (current.version !== parsed.expectedPermissionVersion) {
      throw new JobExternalPublicationConflictError(
        "permission",
        parsed.expectedPermissionVersion,
        current.version,
      );
    }
    if (current.mode === "market-only" || current.stopReason === "withdrawn") {
      return project(context, organizationId, parsed.jobId, false);
    }
    if (current.version >= INT4_MAX) {
      throw new JobExternalPublicationRefusedError(
        "version_ceiling",
        "the permission version cannot grow past the SQL integer ceiling",
      );
    }
    const version = current.version + 1;
    const postingVersion = await latestPostingVersion(tx, parsed.jobId);
    if (postingVersion === 0) {
      // A job the posting choke never versioned cannot carry history (posting_version > 0).
      throw new JobExternalPublicationRefusedError(
        "job_not_found",
        `job ${parsed.jobId} has no posting version to record`,
      );
    }
    const written = await tx
      .update(jobExternalPublications)
      .set({ mode: "market-only", version, stopReason: "withdrawn" })
      .where(
        and(
          eq(jobExternalPublications.jobId, parsed.jobId),
          eq(jobExternalPublications.version, current.version),
        ),
      )
      .returning({ version: jobExternalPublications.version });
    assertOneVersion(written, version);
    await appendChange(
      context,
      { jobId: parsed.jobId, organizationId, version, postingVersion },
      "withdraw",
    );
    // The URL stops being public: one outbox event in this transaction (ADR-0234).
    await appendJobPublicationEvent(tx, {
      jobId: parsed.jobId,
      organizationId,
    });
    return project(context, organizationId, parsed.jobId, true);
  });
}
