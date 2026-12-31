import type {
  JobPublicationDeliveryDestination,
  JobPublicationDeliveryNotification,
  JobPublicationDeliveryOutcome,
  JobPublicationDeliveryStatus,
  JobPublicationEventKind,
} from "@matchwire/schema";
import { and, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { jobPublicationDeliveries, jobPublicationOutbox } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The delivery receipts — the ONE writer of `job_publication_deliveries` and
 * the read that says what a destination still has to be told (ADR-0251).
 *
 * Nothing here pages the outbox by a cursor. What is due for a destination is
 * a reconciliation: each job's NEWEST `public_version` in the outbox, against
 * that destination's receipt for the same version. The writer assigns a
 * job's versions under one row lock, so the newest version is a total order
 * per job: a row committed late is simply the newest version at the next
 * read, and an older version is never a candidate — a stale `updated` cannot
 * follow a later `removed` because it is never read at all.
 *
 * A receipt records what a destination ACCEPTED. `accepted` rows are never
 * rewritten, and each destination's rows are its own: the two share the
 * outbox and nothing else.
 *
 * This module reads the outbox and never writes it, and it reads no table of
 * the product: whether a job is public is not decided here.
 */

/** One job version a destination has not settled, as {@link listDueJobPublicationDeliveries} returns it. */
export interface DueJobPublicationDelivery {
  jobId: string;
  organizationId: string;
  publicVersion: number;
  /** The event's kind — the ORDER of the candidates only, never what to announce. */
  eventKind: JobPublicationEventKind;
  /** Attempts this version already used at this destination (0 without a receipt). */
  attempts: number;
  /** The notification this destination last accepted for this job, at any version. */
  lastAccepted: JobPublicationDeliveryNotification | null;
}

/** The candidate read's page ceiling, the ADR-0100 bound. */
export const JOB_PUBLICATION_DELIVERIES_MAX_LIMIT = 500;

function assertLimit(limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > JOB_PUBLICATION_DELIVERIES_MAX_LIMIT) {
    throw new RangeError(`limit must be 1..${JOB_PUBLICATION_DELIVERIES_MAX_LIMIT}, got ${limit}`);
  }
}

/**
 * What `destination` is still owed: every job whose newest outbox version has
 * no receipt there, or a `pending` one whose time has come. Removals come
 * first, then the oldest event, so a full page never makes a removal wait
 * behind updates. One ordered pass over the outbox's newest-version index,
 * whose keys are every column this read selects: where the outbox's pages
 * are all-visible (it is append-only, so after a vacuum they are) the table
 * itself is not visited. The destination's receipts are read whole beside it,
 * so the cost follows both tables' sizes.
 */
export async function listDueJobPublicationDeliveries(
  db: AnyDb | Transaction,
  input: { destination: JobPublicationDeliveryDestination; limit?: number },
): Promise<DueJobPublicationDelivery[]> {
  const limit = input.limit ?? 100;
  assertLimit(limit);
  const result = await db.execute<DueJobPublicationDelivery & Record<string, unknown>>(sql`
    WITH latest AS (
      SELECT DISTINCT ON (o.job_id) o.id, o.job_id, o.organization_id, o.public_version, o.kind
      FROM ${jobPublicationOutbox} o
      ORDER BY o.job_id DESC, o.public_version DESC
    )
    SELECT l.job_id AS "jobId", l.organization_id AS "organizationId",
      l.public_version AS "publicVersion", l.kind AS "eventKind",
      coalesce(d.attempts, 0) AS "attempts",
      (SELECT a.notification FROM ${jobPublicationDeliveries} a
        WHERE a.destination = ${input.destination} AND a.job_id = l.job_id
          AND a.status = 'accepted'
        ORDER BY a.public_version DESC LIMIT 1) AS "lastAccepted"
    FROM latest l
    LEFT JOIN ${jobPublicationDeliveries} d
      ON d.destination = ${input.destination} AND d.job_id = l.job_id
        AND d.public_version = l.public_version
    WHERE d.job_id IS NULL
      OR (d.status = 'pending' AND d.next_attempt_at <= statement_timestamp())
    ORDER BY (l.kind = 'removed') DESC, l.id ASC
    LIMIT ${limit}`);
  return result.rows.map((row) => ({
    jobId: row.jobId,
    organizationId: row.organizationId,
    publicVersion: row.publicVersion,
    eventKind: row.eventKind,
    attempts: row.attempts,
    lastAccepted: row.lastAccepted,
  }));
}

/** One attempt's result, as {@link recordJobPublicationDelivery} takes it. */
export interface JobPublicationDeliveryRecord {
  destination: JobPublicationDeliveryDestination;
  jobId: string;
  organizationId: string;
  publicVersion: number;
  notification: JobPublicationDeliveryNotification;
  /** `superseded` is never a caller's word: the writer decides it. */
  status: Exclude<JobPublicationDeliveryStatus, "superseded">;
  outcome: JobPublicationDeliveryOutcome | null;
  attempts: number;
  /** `pending` only: how long, from the DB clock's now, before the next attempt may start. */
  retryAfterMs?: number;
}

const RETRY_AFTER_MAX_MS = 7 * 24 * 60 * 60 * 1000;

function assertRecord(input: JobPublicationDeliveryRecord) {
  if (!UUID_PATTERN.test(input.jobId) || !UUID_PATTERN.test(input.organizationId)) {
    throw new RangeError("jobId and organizationId must be UUIDs");
  }
  if (!Number.isInteger(input.publicVersion) || input.publicVersion < 1) {
    throw new RangeError(`publicVersion must be a positive integer, got ${input.publicVersion}`);
  }
  if (!Number.isInteger(input.attempts) || input.attempts < 0) {
    throw new RangeError(`attempts must be a non-negative integer, got ${input.attempts}`);
  }
  const retry = input.retryAfterMs ?? 0;
  if (!Number.isFinite(retry) || retry < 0 || retry > RETRY_AFTER_MAX_MS) {
    throw new RangeError(`retryAfterMs must be 0..${RETRY_AFTER_MAX_MS}, got ${retry}`);
  }
}

/**
 * Write one attempt's result as the receipt of (destination, job, version),
 * and return the status the receipt holds afterwards.
 *
 * - An `accepted` receipt is never rewritten: a second write returns
 *   `accepted` and changes nothing.
 * - This destination's older versions of the job that were still `pending`
 *   or `failed` become `superseded` in the same transaction: the newer
 *   version carries what there is to say, so nothing older waits or can be
 *   requeued.
 * - A result that arrives for a version OLDER than one already recorded lands
 *   as `superseded` itself, unless the destination accepted it — an
 *   acceptance is a fact and stays one.
 *
 * Writers of one (destination, job) are serialized by a transaction-scoped
 * advisory lock, so two versions written at once cannot each miss the other.
 */
export async function recordJobPublicationDelivery(
  db: AnyDb | Transaction,
  input: JobPublicationDeliveryRecord,
): Promise<JobPublicationDeliveryStatus> {
  assertRecord(input);
  return await withTransaction(db, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`publication-delivery:${input.destination}:${input.jobId}`}, 42))`,
    );
    const sameJob = and(
      eq(jobPublicationDeliveries.destination, input.destination),
      eq(jobPublicationDeliveries.jobId, input.jobId),
    );
    await tx
      .update(jobPublicationDeliveries)
      .set({ status: "superseded", nextAttemptAt: null, updatedAt: sql`clock_timestamp()` })
      .where(
        and(
          sameJob,
          lt(jobPublicationDeliveries.publicVersion, input.publicVersion),
          inArray(jobPublicationDeliveries.status, ["pending", "failed"]),
        ),
      );
    const [newer] = await tx
      .select({ publicVersion: jobPublicationDeliveries.publicVersion })
      .from(jobPublicationDeliveries)
      .where(and(sameJob, gt(jobPublicationDeliveries.publicVersion, input.publicVersion)))
      .limit(1);
    const status: JobPublicationDeliveryStatus =
      newer !== undefined && input.status !== "accepted" ? "superseded" : input.status;
    const written = {
      notification: input.notification,
      status,
      lastOutcome: input.outcome,
      attempts: input.attempts,
      nextAttemptAt:
        status === "pending"
          ? sql`statement_timestamp() + ${input.retryAfterMs ?? 0} * interval '1 millisecond'`
          : null,
      acceptedAt: status === "accepted" ? sql`statement_timestamp()` : null,
    };
    const [row] = await tx
      .insert(jobPublicationDeliveries)
      .values({
        destination: input.destination,
        jobId: input.jobId,
        organizationId: input.organizationId,
        publicVersion: input.publicVersion,
        ...written,
      })
      .onConflictDoUpdate({
        target: [
          jobPublicationDeliveries.destination,
          jobPublicationDeliveries.jobId,
          jobPublicationDeliveries.publicVersion,
        ],
        set: { ...written, updatedAt: sql`clock_timestamp()` },
        setWhere: sql`${jobPublicationDeliveries.status} <> 'accepted'`,
      })
      .returning({ status: jobPublicationDeliveries.status });
    // No row back: the conflict met an `accepted` receipt and left it alone.
    return row?.status ?? "accepted";
  });
}

/**
 * How many notifications `destination` accepted at or after `since`, by what
 * they said — the material a destination's own daily allowance is counted
 * from. Acceptances only: a refused call is not in this count.
 */
export async function countAcceptedJobPublicationDeliveries(
  db: AnyDb | Transaction,
  input: { destination: JobPublicationDeliveryDestination; since: Date },
): Promise<Record<JobPublicationDeliveryNotification, number>> {
  const rows = await db
    .select({
      notification: jobPublicationDeliveries.notification,
      total: sql<number>`count(*)::int`,
    })
    .from(jobPublicationDeliveries)
    .where(
      and(
        eq(jobPublicationDeliveries.destination, input.destination),
        eq(jobPublicationDeliveries.status, "accepted"),
        sql`${jobPublicationDeliveries.acceptedAt} >= ${input.since.toISOString()}::timestamptz`,
      ),
    )
    .groupBy(jobPublicationDeliveries.notification);
  const counts = { updated: 0, removed: 0 };
  for (const row of rows) counts[row.notification] = row.total;
  return counts;
}

/**
 * Whether `destination` asked to be left alone for now: a `pending` receipt
 * whose last answer was `rate_limited` and whose next attempt is still in the
 * future. The wait a destination names is the destination's, not one URL's.
 */
export async function isJobPublicationDestinationRateLimited(
  db: AnyDb | Transaction,
  destination: JobPublicationDeliveryDestination,
): Promise<boolean> {
  const [row] = await db
    .select({ jobId: jobPublicationDeliveries.jobId })
    .from(jobPublicationDeliveries)
    .where(
      and(
        eq(jobPublicationDeliveries.destination, destination),
        eq(jobPublicationDeliveries.status, "pending"),
        eq(jobPublicationDeliveries.lastOutcome, "rate_limited"),
        sql`${jobPublicationDeliveries.nextAttemptAt} > statement_timestamp()`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** One `failed` receipt as the summary lists it — refs, a word and a count; never a URL. */
export interface FailedJobPublicationDelivery {
  jobId: string;
  publicVersion: number;
  lastOutcome: JobPublicationDeliveryOutcome | null;
  attempts: number;
}

/** One destination's receipts at a glance, for the operator's status read. */
export interface JobPublicationDeliverySummary {
  counts: Record<JobPublicationDeliveryStatus, number>;
  /** Seconds the oldest `pending` receipt has existed, or `null` with none. */
  oldestPendingSeconds: number | null;
  /** The `failed` receipts, oldest first, at most {@link JOB_PUBLICATION_DELIVERIES_MAX_LIMIT}. */
  failed: FailedJobPublicationDelivery[];
}

export async function summarizeJobPublicationDeliveries(
  db: AnyDb | Transaction,
  destination: JobPublicationDeliveryDestination,
): Promise<JobPublicationDeliverySummary> {
  const ofDestination = eq(jobPublicationDeliveries.destination, destination);
  const grouped = await db
    .select({
      status: jobPublicationDeliveries.status,
      total: sql<number>`count(*)::int`,
      oldestSeconds: sql<number>`floor(extract(epoch FROM statement_timestamp() - min(${jobPublicationDeliveries.createdAt})))::int`,
    })
    .from(jobPublicationDeliveries)
    .where(ofDestination)
    .groupBy(jobPublicationDeliveries.status);
  const counts = { pending: 0, accepted: 0, unneeded: 0, superseded: 0, failed: 0 };
  let oldestPendingSeconds: number | null = null;
  for (const row of grouped) {
    counts[row.status] = row.total;
    if (row.status === "pending") oldestPendingSeconds = row.oldestSeconds;
  }
  const failed = await db
    .select({
      jobId: jobPublicationDeliveries.jobId,
      publicVersion: jobPublicationDeliveries.publicVersion,
      lastOutcome: jobPublicationDeliveries.lastOutcome,
      attempts: jobPublicationDeliveries.attempts,
    })
    .from(jobPublicationDeliveries)
    .where(and(ofDestination, eq(jobPublicationDeliveries.status, "failed")))
    .orderBy(jobPublicationDeliveries.updatedAt, jobPublicationDeliveries.jobId)
    .limit(JOB_PUBLICATION_DELIVERIES_MAX_LIMIT);
  return { counts, oldestPendingSeconds, failed };
}

/**
 * The operator's way back: `failed` receipts of `destination` — all of them,
 * or one job's — return to `pending` with their attempts cleared and their
 * time now. Nothing in any other status moves. Returns how many moved.
 */
export async function requeueFailedJobPublicationDeliveries(
  db: AnyDb | Transaction,
  input: { destination: JobPublicationDeliveryDestination; jobId?: string },
): Promise<number> {
  if (input.jobId !== undefined && !UUID_PATTERN.test(input.jobId)) return 0;
  const moved = await db
    .update(jobPublicationDeliveries)
    .set({
      status: "pending",
      attempts: 0,
      nextAttemptAt: sql`statement_timestamp()`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(jobPublicationDeliveries.destination, input.destination),
        eq(jobPublicationDeliveries.status, "failed"),
        input.jobId === undefined ? undefined : eq(jobPublicationDeliveries.jobId, input.jobId),
      ),
    )
    .returning({ jobId: jobPublicationDeliveries.jobId });
  return moved.length;
}
