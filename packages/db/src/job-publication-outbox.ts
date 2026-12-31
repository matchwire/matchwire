import { hasExtension, jobListingAfterCommitSlot, runAfterCommitHooks } from "@matchwire/edition";
import type { JobPostingViewer } from "./job-visibility";
import { type JobPublicationEventKind, publicJobPath } from "@matchwire/schema";
import { and, asc, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { getPublicJobFace } from "./job-public-publication";
import { jobExternalPublications as permission, jobPublicationOutbox as outbox } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The versioned publication outbox — the ONE writer of `job_publication_outbox`
 * and, with the grant/withdraw choke, a co-owner of `job_external_publications`
 * for exactly two columns: the delivery instants `first_published_at` and
 * `content_updated_at` (ADR-0082 reserved them for this ledger).
 *
 * One judgement, many consumers. The writer does not decide what the URL is:
 * it reads the same {@link getPublicJobFace} the anonymous page serves, in the
 * caller's own transaction, and records the answer as an event — `updated`
 * when the face is `public`, `removed` otherwise. So the event and the page
 * cannot disagree at the instant of the write, and the adapters that read the
 * ledger re-read the face before they deliver (the ledger is a hint; the
 * current read is the truth).
 *
 * The producer rule: every choke that changes an input of the judgement —
 * market publication, posting content, external permission, the requisition
 * seat — calls {@link appendJobPublicationEvent} at the end of its own
 * transaction; the expiry sweep appends the reached deadlines; the deletion
 * tombstone trigger (migrations 0226 and 0280) appends the last word when `jobs`
 * loses a row. Transport layers never call this.
 *
 * Per-job order is total (`public_version`, UNIQUE per job); the identity
 * `id` orders events across jobs and is not a delivery cursor. The delivery
 * side reads each job's NEWEST version and reconciles it with its receipts
 * (`job-publication-delivery.ts`, ADR-0251), so an older version is never
 * read and a stale `updated` cannot resurrect a URL after a later `removed`.
 *
 * ONE lock order for every producer: the writer's first statement locks the
 * job's `job_external_publications` row `FOR UPDATE` — the same row the
 * grant/withdraw choke already holds when it calls in — and only then reads
 * the face and the series. A seat transition or a save that reaches the
 * writer therefore queues behind an in-flight grant/withdraw instead of
 * meeting it from the other side (no advisory lock, no second order to
 * deadlock against); a job with no permission row has no series to
 * serialize, and the writer returns before touching anything.
 */

/** One outbox row as the readers return it, with the URL's app-relative path joined. */
export interface JobPublicationEvent {
  id: number;
  jobId: string;
  organizationId: string;
  publicVersion: number;
  kind: JobPublicationEventKind;
  occurredAt: Date;
  /** `publicJobPath(jobId)` — the adapters join it to the public web origin. */
  publicPath: string;
}

const EVENT_COLUMNS = {
  id: outbox.id,
  jobId: outbox.jobId,
  organizationId: outbox.organizationId,
  publicVersion: outbox.publicVersion,
  kind: outbox.kind,
  occurredAt: outbox.occurredAt,
} as const;

function toEvent(row: Omit<JobPublicationEvent, "publicPath">): JobPublicationEvent {
  return { ...row, publicPath: publicJobPath(row.jobId) };
}

async function latestInTx(tx: Transaction, jobId: string) {
  const [row] = await tx
    .select(EVENT_COLUMNS)
    .from(outbox)
    .where(eq(outbox.jobId, jobId))
    .orderBy(desc(outbox.publicVersion))
    .limit(1);
  return row;
}

/**
 * Append the job's current public fact to its series, inside the caller's
 * OPEN transaction (a choke's own, after its writes). Returns the written
 * event, or `null` when nothing was written:
 *
 * - a job that was never granted external permission (no permission row, or
 *   `version = 0`) writes nothing — a URL never announced is never withdrawn;
 * - a `removed` is written only over a standing `updated`: a series starts
 *   with the `updated` that first announced the URL, and a `removed` after a
 *   `removed` (or before any `updated`) is no change to deliver;
 * - an `updated` is written every time (the content may have changed), and
 *   stamps `content_updated_at` — and `first_published_at` on the first —
 *   with the event's own instant.
 */
export async function appendJobPublicationEvent(
  tx: Transaction,
  input: {
    jobId: string;
    organizationId: string;
    /**
     * The kind the caller expects (the expiry sweep's `removed`): when the face
     * re-read under the lock says otherwise — a deadline extended between the
     * sweep's scan and its write — nothing is written.
     */
    expectKind?: JobPublicationEventKind;
  },
): Promise<JobPublicationEvent | null> {
  if (!UUID_PATTERN.test(input.jobId)) return null;
  // The series lock: the permission row, taken FOR UPDATE before any read
  // (a no-op re-lock inside the grant/withdraw choke's own transaction).
  const [granted] = await tx
    .select({ version: permission.version })
    .from(permission)
    .where(
      and(eq(permission.jobId, input.jobId), eq(permission.organizationId, input.organizationId)),
    )
    .limit(1)
    .for("update");
  if (granted === undefined || granted.version === 0) return null;
  const face = await getPublicJobFace(tx, input.jobId);
  const kind: JobPublicationEventKind = face.kind === "public" ? "updated" : "removed";
  if (input.expectKind !== undefined && kind !== input.expectKind) return null;
  const previous = await latestInTx(tx, input.jobId);
  if (kind === "removed" && previous?.kind !== "updated") return null;
  const [written] = await tx
    .insert(outbox)
    .values({
      jobId: input.jobId,
      organizationId: input.organizationId,
      publicVersion: (previous?.publicVersion ?? 0) + 1,
      kind,
    })
    .returning(EVENT_COLUMNS);
  if (written === undefined) throw new Error("publication outbox insert returned no row");
  if (kind === "updated") {
    await tx
      .update(permission)
      .set({
        contentUpdatedAt: written.occurredAt,
        firstPublishedAt: sql`coalesce(${permission.firstPublishedAt}, ${written.occurredAt})`,
      })
      .where(eq(permission.jobId, input.jobId));
  }
  return toEvent(written);
}

/** Only an updated event can start the series. Re-grants keep its version history. */
export function announceListing(
  db: AnyDb,
  event: JobPublicationEvent | null,
  viewer: JobPostingViewer,
  origin: { source?: "ui" | "mcp" | "import"; operation?: object | null },
) {
  if (
    event?.kind !== "updated" ||
    event.publicVersion !== 1 ||
    "rollback" in db ||
    viewer.side !== "staff" ||
    !viewer.personId ||
    !origin.source ||
    origin.source === "import" ||
    !hasExtension(jobListingAfterCommitSlot)
  )
    return;
  void runAfterCommitHooks(
    jobListingAfterCommitSlot,
    Object.freeze({
      organizationId: event.organizationId,
      jobId: event.jobId,
      publicVersion: event.publicVersion,
      writtenAt: event.occurredAt.toISOString(),
      personId: viewer.personId,
      source: origin.source,
      operation: origin.operation ?? null,
    }),
    () => console.error("Job listing after-commit hook failed"),
  );
}

/** The keyset page size ceiling, the ADR-0100 bound. */
export const JOB_PUBLICATION_EVENTS_MAX_LIMIT = 500;

function isOutOfRangeLimit(limit: number) {
  return !Number.isInteger(limit) || limit < 1 || limit > JOB_PUBLICATION_EVENTS_MAX_LIMIT;
}

/**
 * The ledger in global order: events strictly after `afterId` (0 = from the
 * start), at most `limit` (1..500). A page never repeats a row, but a row
 * whose transaction commits after a larger id was read lands behind
 * `afterId` — which is why the delivery side does not page with this read
 * and reconciles each job's newest version instead (ADR-0251). It serves
 * inspection and the ledger's own tests.
 */
export async function listJobPublicationEvents(
  db: AnyDb | Transaction,
  page: { afterId?: number; limit?: number } = {},
): Promise<JobPublicationEvent[]> {
  const afterId = page.afterId ?? 0;
  const limit = page.limit ?? 100;
  if (!Number.isInteger(afterId) || afterId < 0) {
    throw new RangeError(`afterId must be a non-negative integer, got ${afterId}`);
  }
  if (isOutOfRangeLimit(limit)) {
    throw new RangeError(`limit must be 1..${JOB_PUBLICATION_EVENTS_MAX_LIMIT}, got ${limit}`);
  }
  const rows = await db
    .select(EVENT_COLUMNS)
    .from(outbox)
    .where(gt(outbox.id, afterId))
    .orderBy(asc(outbox.id))
    .limit(limit);
  return rows.map(toEvent);
}

/** The job's newest event (its highest `public_version`), or `null` when the series is empty. */
export async function latestJobPublicationEvent(
  db: AnyDb | Transaction,
  jobId: string,
): Promise<JobPublicationEvent | null> {
  if (!UUID_PATTERN.test(jobId)) return null;
  const [row] = await db
    .select(EVENT_COLUMNS)
    .from(outbox)
    .where(eq(outbox.jobId, jobId))
    .orderBy(desc(outbox.publicVersion))
    .limit(1);
  return row === undefined ? null : toEvent(row);
}

/** One sweep visits at most this many reached deadlines; the cadence drains a backlog. */
export const JOB_PUBLICATION_EXPIRY_SWEEP_MAX_JOBS = 500;

export interface JobPublicationExpirySweepResult {
  /** The `removed` events this run wrote. */
  removed: number;
}

/**
 * The deadline's producer: every indexable, unwithdrawn permission whose
 * `valid_through` is at or before the DB clock and whose series still ends
 * on `updated` gets one `removed` event, each in its own
 * transaction through the same writer (so the face is re-read under the
 * per-job lock and a deadline extended between the scan and the write is
 * seen). Stateless and idempotent: a re-run finds nothing, because the
 * series then ends on `removed`. The anonymous page never waits for this —
 * its 410 is the DB clock on read — so a sweep that is down delays only the
 * search engines' notice, and a sweep that returns catches up.
 */
export async function sweepExpiredJobPublications(
  db: AnyDb,
): Promise<JobPublicationExpirySweepResult> {
  const due = await db
    .select({ jobId: permission.jobId, organizationId: permission.organizationId })
    .from(permission)
    .where(
      and(
        eq(permission.mode, "indexable"),
        isNull(permission.stopReason),
        sql`${permission.validThrough} <= statement_timestamp()`,
        sql`(SELECT o.kind FROM ${outbox} o WHERE o.job_id = ${permission.jobId}
          ORDER BY o.public_version DESC LIMIT 1) = 'updated'`,
      ),
    )
    .orderBy(asc(permission.jobId))
    .limit(JOB_PUBLICATION_EXPIRY_SWEEP_MAX_JOBS);
  let removed = 0;
  for (const row of due) {
    const event = await withTransaction(db, (tx) =>
      appendJobPublicationEvent(tx, { ...row, expectKind: "removed" }),
    );
    if (event !== null) removed += 1;
  }
  return { removed };
}
