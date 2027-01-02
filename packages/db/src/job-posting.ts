import {
  type JobPostingCommit,
  jobPostingAfterCommitSlot,
  runAfterCommitHooks,
  hasExtension,
} from "@matchwire/edition";
import {
  canonicalizeJobLocations,
  deriveJobFacts,
  type DisclosureContext,
  displayRequisitionState,
  isClosedRequisitionState,
  type JobFacts,
  type JobPosting,
  type JobPostingPublishItemId,
  JOB_FAN_MAX_ATTEMPTS,
  JOB_FAN_TASK,
  jobFanJobKey,
  jobPostingPublishReadiness,
  jobPostingSchema,
  jobPostingWriteSchema,
  listedSkillNames,
  NOTIFICATION_EVENT_VERSION,
  type NotificationChannel,
  occupationNumbersOnly,
  REINDEX_JOB_TASK,
} from "@matchwire/schema";
import {
  and,
  desc,
  eq,
  getTableName,
  inArray,
  isNotNull,
  isNull,
  max,
  type SQL,
  sql,
} from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import {
  type JobPostingViewer,
  jobStaffVisibilitySql,
  jobOrganizationCondition,
  jobVisibilityCondition,
} from "./job-visibility";
import { jobRecruitingSql } from "./job-recruitment";
import { seatCreatedJobOwner, seatOwnerOnUnstaffedJob } from "./job-staff";
import { lapseMatchDeclinesForJobChange } from "./match-declines";
import { jobMatchProjection } from "./match-relevant-projection";
import { requireOccupationRows } from "./occupations";
import { defaultChannels } from "./notification-channels";
import {
  publishNotification,
  type PublishNotificationResult,
  publishNotificationsBestEffort,
} from "./notifications";
import { ORGANIZATION_SEARCH_MAX_LIMIT } from "./org";
import { announceListing, appendJobPublicationEvent } from "./job-publication-outbox";
import { enqueueJobInTx } from "./queue";
import { recountJobSkillTerms } from "./term-aggregates";
import {
  candidacies,
  interests,
  jobs,
  jobStaffAssignments,
  jobVersions,
  organizations,
  orgMemberships,
  requisitions,
} from "./schema";
import { type AnyDb, type OuterDb, type Transaction, withTransaction } from "./transaction";

/**
 * Job-posting choke points (ADR-0082): the only read/write path for canonical postings. Nothing else writes
 * `jobs.posting`, `jobs.published_at`, or `job_versions`.
 *
 * Conventions enforced here:
 * - Every write `jobPostingWriteSchema.parse`s its input before touching the DB (ADR-0065 + the ADR-0153
 *   write-boundary ceilings; reject = no write, the ZodError propagates). Reads keep the untightened
 *   `jobPostingSchema` so stored documents always read back.
 * - Every access runs inside one `withTransaction` transaction; a job outside the context's organization is invisible, not
 *   an error shape that leaks existence.
 * - Writes serialize per job via `SELECT … FOR UPDATE` on the jobs row and append `job_versions` rows —
 *   append-only history of ADVERTISED working conditions, `UNIQUE(job_id, version)` as the backstop.
 * - The publish gate is enforced here — publish, and save-while-published — so no caller (web or MCP) can put an
 *   incomplete posting live: the statutory floor (Employment Security Act Article 5-3) judged by the one pure
 *   `jobPostingPublishReadiness` evaluator.
 * - Publication is `published_at` (nullable timestamp), never a status enum (ADR-0082): publish/unpublish do not
 *   append versions — visibility is not posting content.
 * - Reindex pairing rides the choke point's own transaction (ADR-0082): every successful
 *   create/save/publish/unpublish enqueues `rag:reindex_job({ organizationId, jobId })` via raw SQL
 *   `graphile_worker.add_job` inside the same `withTransaction` transaction (publish state changes index visibility),
 *   so the write and its enqueue commit or roll back atomically — an enqueue failure fails the whole write.
 * - Staff-side visibility (ADR-0149): every read/write takes a required {@link JobPostingViewer} and, on the
 *   staff side, composes `jobStaffVisibilitySql` choke-internally — an `assignee_only` job is indistinguishable
 *   from a missing one for a non-assignee (reads return `null`/omit; write prologues throw the same RangeError
 *   as cross-organization). The candidate/engine side never carries the axis (`published_at` stays the market's
 *   only visibility fact). The flag's ONE writer is {@link setJobAssigneeOnly} — human web UI only, no MCP tool,
 *   no version append, no reindex (assignments and this flag never reach chunks or matching).
 */

/** Optimistic-concurrency reject: the posting changed since the caller loaded it. */
export class JobPostingVersionConflictError extends Error {
  override name = "JobPostingVersionConflictError";
  readonly expectedVersion: number;
  readonly latestVersion: number;

  constructor(expectedVersion: number, latestVersion: number) {
    super(
      `posting changed elsewhere — expected version ${expectedVersion}, latest is ${latestVersion}; reload and retry`,
    );
    this.expectedVersion = expectedVersion;
    this.latestVersion = latestVersion;
  }
}

export type JobPostingRefusalReason =
  | "job_closed"
  | "job_not_found"
  | "not_assignee"
  | "no_active_owner"
  | "draft_in_use";

/**
 * Typed domain refusal with zero writes. The reason-carrying shape lets future
 * refusal reasons remain additive instead of requiring new single-purpose
 * classes. `job_closed` only ever fires on a job
 * already visible to the caller's organization (the guard runs after the row
 * lock), so it leaks nothing. The `setJobAssigneeOnly` trio (ADR-0149):
 * `job_not_found` folds nonexistent, cross-organization, AND
 * assignee-only-invisible into ONE indistinguishable answer (no existence
 * oracle); `not_assignee` / `no_active_owner` only ever fire on a job the
 * actor already sees. `draft_in_use` is {@link deleteDraftJob}'s: the row is
 * published or already has a candidate relationship, so it is no longer the
 * empty draft the duplicate just made.
 */
export class JobPostingRefusedError extends Error {
  override name = "JobPostingRefusedError";
  constructor(
    readonly reason: JobPostingRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Publish-gate reject: publishing an incomplete posting, or saving a
 * gate-breaking posting while published. Carries the unmet statutory item ids
 * (Employment Security Act Article 5-3) so the UI / MCP caller can render
 * exactly what is missing.
 */
export class JobPostingNotPublishableError extends Error {
  override name = "JobPostingNotPublishableError";

  constructor(readonly unmetItems: JobPostingPublishItemId[]) {
    super(`the posting does not meet the statutory publish items: ${unmetItems.join(", ")}`);
  }
}

/**
 * Whether one job is PUBLISHED in the named organization — the fact the MCP
 * employer writes read before an outward move toward a candidate: the posting
 * being live is the hiring team's permission, so those writes pass while this
 * is true and refuse while it is not. A nonexistent, cross-organization, or
 * garbage id is `false`, indistinguishable from unpublished (fail closed).
 */
export async function jobPublishedInOrganization(
  db: AnyDb | Transaction,
  organizationId: string,
  jobId: string,
): Promise<boolean> {
  if (!UUID_PATTERN.test(jobId)) return false;
  const [job] = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(eq(jobs.id, jobId), eq(jobs.organizationId, organizationId), isNotNull(jobs.publishedAt)),
    )
    .limit(1);
  return job !== undefined;
}

// Candidates and the engine share a visibility scope. Only display reads
// follow a rename, so comparisons with the saved version remain stable.
type EmployerName = "stored" | "current";

function readPosting(
  row: { posting: unknown; organizationName: string },
  employerName: EmployerName,
): JobPosting {
  const posting = jobPostingSchema.parse(row.posting);
  if (employerName === "current") posting.hiringOrganization.name = row.organizationName;
  return posting;
}

/** What {@link getJobPosting} returns for an existing, visible job. */
export interface JobPostingRecord {
  jobId: string;
  organizationId: string;
  posting: JobPosting;
  /** Latest `job_versions.version` (0 when no version row exists yet). */
  version: number;
  /** Published ⇔ non-null (ADR-0082). */
  publishedAt: Date | null;
  /** Staff-side confidentiality flag (ADR-0149) — staff faces only, never the candidate contract. */
  assigneeOnly: boolean;
  updatedAt: Date;
}

interface JobPostingOrigin {
  source?: NonNullable<JobPostingCommit["source"]>;
  operation?: object | null;
}

export interface CreateJobPostingInput extends JobPostingOrigin {
  personId?: string | null;
  /**
   * The staff member to seat as the job's only owner in the creating transaction. Separate from `personId`,
   * which names the origin of the write. Omitted or `null` seats nobody.
   */
  ownerPersonId?: string | null;
  posting: JobPosting;
}

export interface SaveJobPostingInput extends JobPostingOrigin {
  jobId: string;
  posting: JobPosting;
  /** The version the caller loaded — the optimistic-concurrency token. */
  expectedVersion: number;
}

export interface PublishJobPostingInput extends JobPostingOrigin {
  jobId: string;
  /** The version the caller loaded — publish does NOT increment it. */
  expectedVersion: number;
  /**
   * Opaque `subject_token` of the actor driving the publish: the `job_published` event's recipient. Omitted =
   * no event (existing-caller behavior unchanged); `unpublishJobPosting` ignores it (publishing is the only
   * event).
   */
  actorToken?: string;
}

/**
 * Read one posting through the viewer's {@link DisclosureContext}. Returns
 * `null` for a STAFF viewer when the job does not exist in the context's
 * organization (another organization's job is indistinguishable from a
 * missing one — fail closed), or when it is `assignee_only` and the staff
 * viewer is not one of its assignees (ADR-0149 — the same indistinguishable
 * `null`). A candidate/engine viewer reads the whole install's market
 * (ADR-0070) — both narrowings live in the viewer seam, see
 * {@link jobOrganizationCondition}. Publication is NOT filtered here;
 * candidate surfaces gate on the returned `publishedAt` (ADR-0082). The
 * stored document is re-`parse`d on the way out, so callers always hold a
 * valid {@link JobPosting}.
 *
 * `context: null` says the caller HAS no organization to state — the exact
 * arm {@link jobOrganizationCondition} already documents (a candidate face,
 * whose credential carries none). It is admissible only WITH the
 * candidate/engine viewer; a staff read arriving without one throws there
 * rather than silently serving that viewer the whole market.
 *
 * Also accepts a {@link Transaction}: a writer that checks the published
 * posting inside its own transaction reads through here, keeping all
 * posting reads behind the ADR-0082 choke points.
 */
export async function getJobPosting(
  db: AnyDb | Transaction,
  context: DisclosureContext | null,
  viewer: JobPostingViewer,
  jobId: string,
  employerName: EmployerName = "stored",
): Promise<JobPostingRecord | null> {
  return await withTransaction(db, async (tx) => {
    const [job] = await tx
      .select({
        id: jobs.id,
        organizationId: jobs.organizationId,
        organizationName: organizations.name,
        posting: jobs.posting,
        publishedAt: jobs.publishedAt,
        assigneeOnly: jobs.assigneeOnly,
        updatedAt: jobs.updatedAt,
        version: jobRowLatestVersion(),
      })
      .from(jobs)
      .innerJoin(organizations, eq(organizations.id, jobs.organizationId))
      .where(
        and(
          eq(jobs.id, jobId),
          jobOrganizationCondition(viewer, context),
          jobVisibilityCondition(viewer),
        ),
      )
      .limit(1);
    if (job === undefined) return null;
    return {
      jobId: job.id,
      organizationId: job.organizationId,
      posting: readPosting(job, employerName),
      version: job.version,
      publishedAt: job.publishedAt,
      assigneeOnly: job.assigneeOnly,
      updatedAt: job.updatedAt,
    };
  });
}

/**
 * Shared job-summary read (ADR-0082): the {@link JobFacts} fragment for decision detail and the
 * engagement rail — title / summary excerpt / salary / remote / employment type / location / occupations / the
 * published visibility fact. Returns `null` when the job does not exist in the context's organization (cross-organization
 * is indistinguishable from missing — the same fail-closed behavior as {@link getJobPosting}; a malformed id is
 * the same `null`, never a Postgres cast error).
 *
 * Deliberately NOT a {@link getJobPosting} pass-through: the facts read is field-level lenient
 * (`deriveJobFacts` — a degraded stored document folds per field instead of throwing) and reads only the three
 * columns it needs — no strict whole-document parse, no `job_versions` probe. It lives here because job rows
 * are this module's holding (ADR-0082 choke reads).
 *
 * Also accepts a {@link Transaction} for composed operations.
 */
export async function getJobFacts(
  db: AnyDb | Transaction,
  context: DisclosureContext | null,
  viewer: JobPostingViewer,
  jobId: string,
): Promise<JobFacts | null> {
  if (!UUID_PATTERN.test(jobId)) return null;
  return await withTransaction(db, async (tx) => {
    const [job] = await tx
      .select({ title: jobs.title, posting: jobs.posting, publishedAt: jobs.publishedAt })
      .from(jobs)
      .where(
        and(
          eq(jobs.id, jobId),
          jobOrganizationCondition(viewer, context),
          jobVisibilityCondition(viewer),
        ),
      )
      .limit(1);
    if (job === undefined) return null;
    return deriveJobFacts({
      title: job.title,
      posting: job.posting,
      publishedAt: job.publishedAt,
    });
  });
}

/**
 * Every posting in the context's organization that the viewer may see, most
 * recently updated first (Stage1: no pagination).
 *
 * Legacy path (ADR-0100): this is the uncapped full-organization scan — every
 * posting transferred AND Zod-parsed per call. New list surfaces MUST read
 * through a paged/keyed choke point instead: the job family's keyed shape is
 * {@link getJobPostingsByIds}; selector-shaped callers (anything
 * that needs no posting field beyond the denormalized title) use
 * {@link listJobPostingSelectors}. The remaining caller
 * is the MCP `list_job_postings` tool, a full-record consumer whose future is
 * a paged full read.
 * Do not add callers.
 */
export async function listJobPostings(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
): Promise<JobPostingRecord[]> {
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({
        id: jobs.id,
        organizationId: jobs.organizationId,
        posting: jobs.posting,
        publishedAt: jobs.publishedAt,
        assigneeOnly: jobs.assigneeOnly,
        updatedAt: jobs.updatedAt,
        version: max(jobVersions.version),
      })
      .from(jobs)
      .leftJoin(jobVersions, eq(jobVersions.jobId, jobs.id))
      .where(and(eq(jobs.organizationId, context.organizationId), jobVisibilityCondition(viewer)))
      .groupBy(jobs.id)
      // The id tie-break makes the order total so a cursor resume sees the
      // same sequence on every call. The file's other reads
      // already order (updated_at desc, id).
      .orderBy(desc(jobs.updatedAt), jobs.id);
    return rows.map((row) => ({
      jobId: row.id,
      organizationId: row.organizationId,
      posting: jobPostingSchema.parse(row.posting),
      version: row.version ?? 0,
      publishedAt: row.publishedAt,
      assigneeOnly: row.assigneeOnly,
      updatedAt: row.updatedAt,
    }));
  });
}

/** The lightweight row {@link listJobPostingSelectors} returns — plain columns only, never the posting document. */
export interface JobPostingSelector {
  jobId: string;
  /**
   * The denormalized NOT NULL `jobs.title` column — synced by the only
   * posting writers ({@link createJobPosting} / {@link saveJobPosting}), so
   * identical to `posting.title` by construction (ADR-0082).
   */
  title: string;
  /** Published ⇔ non-null (ADR-0082). */
  publishedAt: Date | null;
  updatedAt: Date;
}

/** Named, extensible predicate object for {@link listJobPostingSelectors} (the ADR-0100 `filter.openToWork` shape). */
export interface JobPostingSelectorFilter {
  /**
   * `true` → published postings only (`published_at IS NOT NULL`); `false` →
   * drafts only (`published_at IS NULL`); absent → all postings.
   */
  published?: boolean;
}

/**
 * The title-only selector read of the job family (ADR-0100):
 * `SELECT id, title, published_at, updated_at` — never the `posting`
 * JSONB (no document transfer, no `jobPostingSchema.parse`) and never a
 * `job_versions` join. The optional `published` predicate runs in SQL.
 * Order is the canonical `(updated_at DESC, id ASC)` — the legacy list's
 * order plus the deterministic id tiebreak.
 *
 * Deliberately uncapped (recorded in ADR-0100): every consumer is a selector
 * surface rendering the complete option set, and the per-row cost is bounded
 * by construction (plain columns only) — never cite this exception for
 * document-shaped reads.
 */
export async function listJobPostingSelectors(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  filter: JobPostingSelectorFilter = {},
): Promise<JobPostingSelector[]> {
  return await withTransaction(db, async (tx) => {
    const conditions: SQL[] = [eq(jobs.organizationId, context.organizationId)];
    const visibility = jobVisibilityCondition(viewer);
    if (visibility !== undefined) {
      conditions.push(visibility);
    }
    if (filter.published !== undefined) {
      conditions.push(filter.published ? isNotNull(jobs.publishedAt) : isNull(jobs.publishedAt));
    }
    const rows = await tx
      .select({
        id: jobs.id,
        title: jobs.title,
        publishedAt: jobs.publishedAt,
        updatedAt: jobs.updatedAt,
      })
      .from(jobs)
      .where(and(...conditions))
      .orderBy(desc(jobs.updatedAt), jobs.id);
    return rows.map((row) => ({
      jobId: row.id,
      title: row.title,
      publishedAt: row.publishedAt,
      updatedAt: row.updatedAt,
    }));
  });
}

/** {@link getJobPostingsByIds} refuses more ids than this — a keyed fetch is for bounded sets; a caller wanting the corpus must page. */
export const JOB_POSTING_KEYED_FETCH_MAX_IDS = 500;

/**
 * The bounded keyed fetch of the job family (ADR-0100, mirroring
 * `getCandidateProfilesByIds`): exactly `WHERE id IN (…)` plus the viewer
 * seam's narrowings ({@link jobOrganizationCondition} —
 * `organization_id = ?` for a staff viewer, the whole market for
 * candidate/engine) in one `withTransaction` transaction,
 * `(updated_at DESC, id ASC)` order, only fetched rows Zod-parsed. Unknown
 * ids — and, for a staff viewer, cross-organization ids — are silently
 * omitted and indistinguishable, so the caller cannot become a
 * cross-organization existence oracle.
 * `[]` → `[]` without touching the DB; more than
 * {@link JOB_POSTING_KEYED_FETCH_MAX_IDS} ids → `RangeError`.
 *
 * Returns the full {@link JobPostingRecord} shape — drafts included
 * (`publishedAt: null`); published-only filtering is the caller's job,
 * exactly like the legacy {@link listJobPostings} — so any remaining legacy
 * caller migrates drop-in.
 *
 * Also accepts a {@link Transaction} for composed operations.
 */
export async function getJobPostingsByIds(
  db: AnyDb | Transaction,
  context: DisclosureContext | null,
  viewer: JobPostingViewer,
  jobIds: readonly string[],
  employerName: EmployerName = "stored",
): Promise<JobPostingRecord[]> {
  if (jobIds.length > JOB_POSTING_KEYED_FETCH_MAX_IDS) {
    throw new RangeError(
      `keyed fetch is bounded to ${JOB_POSTING_KEYED_FETCH_MAX_IDS} ids (got ${jobIds.length}) — slice or page instead`,
    );
  }
  if (jobIds.length === 0) return [];
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({
        id: jobs.id,
        organizationId: jobs.organizationId,
        organizationName: organizations.name,
        posting: jobs.posting,
        publishedAt: jobs.publishedAt,
        assigneeOnly: jobs.assigneeOnly,
        updatedAt: jobs.updatedAt,
        version: max(jobVersions.version),
      })
      .from(jobs)
      .innerJoin(organizations, eq(organizations.id, jobs.organizationId))
      .leftJoin(jobVersions, eq(jobVersions.jobId, jobs.id))
      .where(
        and(
          jobOrganizationCondition(viewer, context),
          inArray(jobs.id, [...jobIds]),
          jobVisibilityCondition(viewer),
        ),
      )
      .groupBy(jobs.id, organizations.name)
      .orderBy(desc(jobs.updatedAt), jobs.id);
    return rows.map((row) => ({
      jobId: row.id,
      organizationId: row.organizationId,
      posting: readPosting(row, employerName),
      version: row.version ?? 0,
      publishedAt: row.publishedAt,
      assigneeOnly: row.assigneeOnly,
      updatedAt: row.updatedAt,
    }));
  });
}

/** One published posting's identity from the company-keyed read — plain columns, no document. */
export interface PublishedJobIdRow {
  jobId: string;
  organizationId: string;
}

/**
 * The company-keyed published-posting id read: exactly
 * `WHERE organization_id = ANY(…) AND published_at IS NOT NULL` on a job that
 * recruits (so stopped jobs never use up the `LIMIT`), ordered
 * `(published_at DESC, id DESC)`, `LIMIT` in SQL, plain columns only — the
 * `posting` JSONB is never read here; the caller loads documents through
 * {@link getJobPostingsByIds}, which re-judges visibility. Market-wide by
 * construction: publication is the only visibility fact the candidate side
 * reads (ADR-0070/0082). The organization set is bounded to what the
 * registered-name search can hand over ({@link ORGANIZATION_SEARCH_MAX_LIMIT});
 * more → `RangeError`; under a valid limit, `[]` → `[]` without touching the
 * DB.
 */
export async function listPublishedJobIdsForOrganizations(
  db: AnyDb | Transaction,
  input: { organizationIds: readonly string[]; limit: number },
): Promise<PublishedJobIdRow[]> {
  if (input.organizationIds.length > ORGANIZATION_SEARCH_MAX_LIMIT) {
    throw new RangeError(
      `company-keyed read is bounded to ${ORGANIZATION_SEARCH_MAX_LIMIT} organizations (got ${input.organizationIds.length})`,
    );
  }
  if (!Number.isInteger(input.limit) || input.limit < 1) {
    throw new RangeError("limit must be a positive integer");
  }
  if (input.organizationIds.length === 0) return [];
  const rows = await db
    .select({ id: jobs.id, organizationId: jobs.organizationId })
    .from(jobs)
    .where(
      and(
        inArray(jobs.organizationId, [...input.organizationIds]),
        isNotNull(jobs.publishedAt),
        jobRecruitingSql(),
      ),
    )
    .orderBy(desc(jobs.publishedAt), desc(jobs.id))
    .limit(input.limit);
  return rows.map((row) => ({ jobId: row.id, organizationId: row.organizationId }));
}

/**
 * The occupation strip (ADR-0237): a stored reference is the number alone.
 * A writer's display name is dropped here, after the parse and the location
 * canonicalization, so the stored posting = parsed + canonical + stripped,
 * and a re-save of the same numbers in another language cannot move the
 * match-relevant projection. An absent list stays absent (unclassified).
 */
function stripOccupationNames(posting: JobPosting): JobPosting {
  return posting.occupations === undefined
    ? posting
    : { ...posting, occupations: occupationNumbersOnly(posting.occupations) };
}

// RETURNING samples the actual write, including after a wait for the row lock.
// A publication changes neither posting version nor necessarily millisecond.
const postingStamp = {
  jobId: jobs.id,
  organizationId: jobs.organizationId,
  writtenAt: sql<string>`to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  transactionId: sql<string>`pg_current_xact_id()::text`,
};

type PostingStamp = Pick<JobPostingCommit, keyof typeof postingStamp>;
type PostingResult<T> = T & (PostingStamp | { transactionId?: never });

function observesPosting(db: OuterDb): boolean {
  // An AnyDb can hide an open transaction. Its savepoint release isn't a commit.
  return !("rollback" in db) && hasExtension(jobPostingAfterCommitSlot);
}

type PublicationOrders = Required<
  Pick<JobPostingCommit, "jobPublication" | "organizationPublication">
>;

/**
 * Whether the publication just written in `tx` is the first for its job and for
 * its organization (ADR-0082). `before` is the job row locked before the write.
 * The organization is read after it, when the trigger has settled any race.
 */
async function publicationOrders(
  tx: Transaction,
  before: { id: string; firstPublishedAt: Date | null; publicationHistoryKnown: boolean },
  organizationId: string,
): Promise<PublicationOrders> {
  const jobPublication = !before.publicationHistoryKnown
    ? "unknown"
    : before.firstPublishedAt === null
      ? "first"
      : "later";
  const [organization] = await tx
    .select({
      known: organizations.publicationHistoryKnown,
      firstJobId: organizations.firstPublicationJobId,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  const organizationPublication = !organization?.known
    ? "unknown"
    : jobPublication === "first" && organization.firstJobId === before.id
      ? "first"
      : "later";
  return { jobPublication, organizationPublication };
}

function announcePosting(
  event: JobPostingCommit["event"],
  row: PostingStamp,
  personId: string | null,
  origin: JobPostingOrigin,
  publication?: PublicationOrders,
): void {
  const fact: JobPostingCommit = {
    event,
    jobId: row.jobId,
    organizationId: row.organizationId,
    writtenAt: row.writtenAt,
    transactionId: row.transactionId,
    ...publication,
    personId,
    source: origin.source ?? null,
    operation: origin.operation ?? null,
  };
  void runAfterCommitHooks(jobPostingAfterCommitSlot, Object.freeze(fact), () => {
    console.error("Job posting after-commit hook failed");
  });
}

/**
 * Create a job + its version-1 posting in one `withTransaction` transaction.
 * Creation is always a draft (`published_at` NULL) — publication is an
 * explicit, gated step. `organization_id` = the context organization (Stage1: no
 * sub-org picker); the denormalized `jobs.title` syncs from the posting.
 * The reindex enqueue rides the same transaction. With `ownerPersonId` the same
 * transaction seats that person as the job's only owner; a
 * `JobStaffRefusedError` (`not_org_member`, `not_full_staff`) rolls the job
 * back with it.
 */
export async function createJobPosting(
  db: OuterDb,
  context: DisclosureContext,
  input: CreateJobPostingInput,
): Promise<{ jobId: string; version: 1 }> {
  const created = await writeCreation(db, context, input, observesPosting(db));
  created.afterCommit();
  return { jobId: created.jobId, version: 1 };
}

async function writeCreation(
  db: AnyDb,
  context: DisclosureContext,
  input: CreateJobPostingInput,
  observe: boolean,
) {
  // Parse, then canonicalize the work-location pair (the 1.12.0 list is the
  // truth; the deprecated single field stays a truthful mirror) — every
  // stored posting carries the canonical pair.
  const posting = stripOccupationNames(
    canonicalizeJobLocations(jobPostingWriteSchema.parse(input.posting)),
  );
  const created = await withTransaction(db, async (tx) => {
    // Every occupation number must name a row (ADR-0237), checked in this
    // transaction before the insert; an absent list issues no statement.
    await requireOccupationRows(tx, { refs: posting.occupations ?? [] });
    const insert = tx.insert(jobs).values({
      organizationId: context.organizationId,
      title: posting.title,
      posting,
    });
    const [job]: PostingResult<{ jobId: string }>[] = observe
      ? await insert.returning(postingStamp)
      : await insert.returning({ jobId: jobs.id });
    if (job === undefined) {
      throw new Error("job insert returned no row");
    }
    await tx.insert(jobVersions).values({
      organizationId: context.organizationId,
      jobId: job.jobId,
      version: 1,
      posting,
    });
    // The write and its reindex job commit or roll back together.
    await enqueueJobInTx(tx, REINDEX_JOB_TASK, {
      organizationId: context.organizationId,
      jobId: job.jobId,
    });
    if (input.ownerPersonId != null) {
      await seatCreatedJobOwner(tx, context, { jobId: job.jobId, personId: input.ownerPersonId });
    }
    return { jobId: job.jobId, stamp: job.transactionId !== undefined ? job : null };
  });
  return {
    jobId: created.jobId,
    afterCommit() {
      if (created.stamp) announcePosting("created", created.stamp, input.personId ?? null, input);
    },
  };
}

/**
 * The posting write path for existing jobs. In order:
 *
 * 1. `jobPostingWriteSchema.parse(posting)` — reject = no write.
 * 2. One `withTransaction` transaction: lock the jobs row `FOR UPDATE`
 *    (serializes concurrent saves), verify `expectedVersion` equals the
 *    latest `job_versions.version` (mismatch →
 *    {@link JobPostingVersionConflictError}, no write); when the row is
 *    currently published and the new posting fails the statutory gate,
 *    throw {@link JobPostingNotPublishableError} and write nothing — a
 *    published posting can never become statutorily incomplete (taking it
 *    offline is the user's explicit call, never a silent side effect);
 *    otherwise update `jobs.posting` + sync `jobs.title`, and append the
 *    `job_versions` row with `latest + 1`.
 *
 * The `rag:reindex_job` enqueue rides the same transaction; see the module
 * documentation.
 *
 * The closed-seat guard mirrors `saveJobBrief`: a
 * `filled`/`closed` requisition seat refuses the save with the typed
 * {@link JobPostingRefusedError} (`job_closed`) and writes nothing — every
 * face (brief UI, MCP `update_job_posting`, the classify worker) hits the
 * same wall here, the UI branches are UX only. The guard runs after the row
 * lock (visibility first — an invisible job stays a RangeError, no oracle
 * change) and before the version check (a closed refusal must not depend on
 * the caller's version freshness). A job with no requisition row (Stage1's
 * implicit seat), `open`, and `on_hold` all stay writable.
 */
export async function saveJobPosting(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: SaveJobPostingInput,
): Promise<{ version: number }> {
  const saved = await writeEdit(db, context, viewer, input);
  saved.afterCommit(db);
  return { version: saved.version };
}

async function writeEdit(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: SaveJobPostingInput,
) {
  // Same parse-then-canonicalize-then-strip as createJobPosting (the write choke pair).
  const posting = stripOccupationNames(
    canonicalizeJobLocations(jobPostingWriteSchema.parse(input.posting)),
  );
  const result = await withTransaction(db, async (tx) => {
    const job = await lockJob(tx, context, viewer, input.jobId);
    await requireWritableSeat(tx, context, input.jobId);
    const latest = await latestVersion(tx, input.jobId);
    if (latest !== input.expectedVersion) {
      throw new JobPostingVersionConflictError(input.expectedVersion, latest);
    }
    // The row check sits after the version check (a stale caller re-reads
    // first) and before the statutory gate: a published posting handed a
    // number that names no row hears "no such occupation", not "unpublish
    // first".
    await requireOccupationRows(tx, { refs: posting.occupations ?? [] });

    if (job.publishedAt !== null) {
      assertPublishable(posting);
    }

    await tx
      .update(jobs)
      .set({ posting, title: posting.title, updatedAt: sql`now()` })
      .where(eq(jobs.id, input.jobId));

    // The requirements_unmet lapse hook (ADR-0137): the old posting rides the
    // `lockJob` row, so a matching-relevant change (requirements / offered
    // terms — never title/description prose) lapses this job's active
    // requirements_unmet declines in the same transaction. `createJobPosting`
    // needs no hook — a fresh job cannot carry declines (FK), and
    // `publishJobPosting` changes visibility, never content.
    const previous = jobPostingSchema.parse(job.posting);
    if (jobMatchProjection(previous) !== jobMatchProjection(posting)) {
      await lapseMatchDeclinesForJobChange(tx, input.jobId);
    }

    // A save while published re-censuses the search band's vocabulary
    // (ADR-0242) in this transaction: the words the posting listed before
    // (dropped ones fall to zero and leave) and after (added ones stand). A
    // draft's save never reaches the vocabulary — it lists published words.
    if (job.publishedAt !== null) {
      await recountJobSkillTerms(tx, [...listedSkillNames(previous), ...listedSkillNames(posting)]);
    }

    const version = input.expectedVersion + 1;
    await tx.insert(jobVersions).values({
      organizationId: context.organizationId,
      jobId: input.jobId,
      version,
      posting,
    });
    // Keep the content write and reindex enqueue atomic.
    await enqueueJobInTx(tx, REINDEX_JOB_TASK, {
      organizationId: context.organizationId,
      jobId: input.jobId,
    });
    // The public URL's content changed: one outbox event in this transaction (ADR-0234).
    const event = await appendJobPublicationEvent(tx, {
      jobId: input.jobId,
      organizationId: context.organizationId,
    });
    return { version, event };
  });
  return {
    version: result.version,
    afterCommit: (outer: AnyDb) => announceListing(outer, result.event, viewer, input),
  };
}

export interface PublishJobPostingResult {
  publishedAt: Date;
  /** The `job_published` publish result for the actor; empty on no-op or actor-less calls. */
  notifications: PublishNotificationResult[];
  /**
   * False when the post-commit `job_published` publish failed: the
   * publication stands; re-issue with
   * {@link publishJobPublishedNotifications} — the dedupe key
   * (`job_published:<jobId>:<publishedAt ISO>`) makes that idempotent.
   */
  notificationsPublished: boolean;
}

/**
 * Publish: set `published_at = now()` after the statutory gate passes on the
 * current stored posting. No version increment — visibility is not posting
 * content (ADR-0082). Already published = no-op returning the existing
 * timestamp. The reindex enqueue rides the same transaction because
 * publishing changes index visibility.
 *
 * A fresh publish by a staff viewer with a person also seats that person as
 * owner when the job has nobody (`seatOwnerOnUnstaffedJob`), in the same
 * transaction. The seat never refuses the publication.
 *
 * After a fresh publish commits and when `actorToken` was provided, publishes
 * one `job_published` notification to the actor (subject = the job,
 * `dedupeKey` =
 * `job_published:<jobId>:<publishedAt ISO>`). A no-op re-publish (already
 * published) and an actor-less call emit NO event. A publish failure never
 * throws — it flags `notificationsPublished: false`; re-issue with
 * {@link publishJobPublishedNotifications}.
 */
export async function publishJobPosting(
  db: OuterDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: PublishJobPostingInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishJobPostingResult> {
  const written = await writePublication(db, context, viewer, input, observesPosting(db));
  return await finishPublication(db, context, viewer, input, written, channels);
}

async function writePublication(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: PublishJobPostingInput,
  observe: boolean,
) {
  return await withTransaction(db, async (tx) => {
    const job = await loadJobAtVersion(tx, context, viewer, input.jobId, input.expectedVersion);
    if (job.publishedAt !== null) {
      // Reindex is convergent, so an already-published no-op still enqueues;
      // an extra job is harmless and repairs any missed projection.
      await enqueueJobInTx(tx, REINDEX_JOB_TASK, {
        organizationId: context.organizationId,
        jobId: input.jobId,
      });
      return { publishedAt: job.publishedAt, fresh: false, stamp: null };
    }

    const posting = jobPostingSchema.parse(job.posting);
    assertPublishable(posting);

    const update = tx
      .update(jobs)
      .set({ publishedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(jobs.id, input.jobId));
    const [updated]: PostingResult<{ publishedAt: Date | null }>[] = observe
      ? await update.returning({ ...postingStamp, publishedAt: jobs.publishedAt })
      : await update.returning({ publishedAt: jobs.publishedAt });
    if (updated?.publishedAt == null) {
      throw new Error("publish returned no timestamp");
    }
    const publication =
      updated.transactionId !== undefined
        ? await publicationOrders(tx, job, context.organizationId)
        : undefined;
    // The posting's listed skills join the search band's vocabulary
    // (ADR-0242) in this transaction — the row is published as of the UPDATE
    // above, so the per-term census already counts it.
    await recountJobSkillTerms(tx, listedSkillNames(posting));
    // A job with nobody on it gets the publishing staff member as owner, so
    // what the candidate does next has an addressee.
    if (viewer.side === "staff" && viewer.personId !== null) {
      await seatOwnerOnUnstaffedJob(tx, context, {
        jobId: input.jobId,
        personId: viewer.personId,
      });
    }
    // Visibility and the reindex enqueue must commit atomically.
    await enqueueJobInTx(tx, REINDEX_JOB_TASK, {
      organizationId: context.organizationId,
      jobId: input.jobId,
    });
    // The publication fan-out rides the FRESH branch only — the
    // `job_published` notification's "only when publication is a new fact"
    // line; a no-op re-publish repairs nothing a daily walk does not. Same
    // transaction: a failed enqueue rolls the publish back (fail-closed).
    await enqueueJobInTx(
      tx,
      JOB_FAN_TASK,
      { organizationId: context.organizationId, jobId: input.jobId },
      { jobKey: jobFanJobKey(input.jobId), maxAttempts: JOB_FAN_MAX_ATTEMPTS },
    );
    // Market publication is an input of the public judgement: one outbox
    // event in this transaction (ADR-0234); a no-op re-publish changes nothing.
    const event = await appendJobPublicationEvent(tx, {
      jobId: input.jobId,
      organizationId: context.organizationId,
    });
    return {
      publishedAt: updated.publishedAt,
      fresh: true,
      event,
      stamp: updated.transactionId !== undefined ? updated : null,
      publication,
    };
  });
}

async function finishPublication(
  db: OuterDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: PublishJobPostingInput,
  written: Awaited<ReturnType<typeof writePublication>>,
  channels: readonly NotificationChannel[],
): Promise<PublishJobPostingResult> {
  if (written.event) announceListing(db, written.event, viewer, input);
  if (written.stamp) {
    announcePosting(
      "published",
      written.stamp,
      viewer.side === "staff" ? viewer.personId : null,
      input,
      written.publication,
    );
  }
  const actorToken = input.actorToken;
  if (!written.fresh || actorToken === undefined) {
    // No event: an already-published no-op is not a new fact, and an
    // actor-less call keeps every existing caller's behavior unchanged.
    return { publishedAt: written.publishedAt, notifications: [], notificationsPublished: true };
  }
  // Notify after commit with row-first, at-least-once semantics: publication
  // is durable DB state, so notification failure flags instead of throwing.
  const { notifications, notificationsPublished } = await publishNotificationsBestEffort(
    "publishJobPosting",
    () =>
      publishJobPublishedNotifications(db, context, { jobId: input.jobId, actorToken }, channels),
  );
  return { publishedAt: written.publishedAt, notifications, notificationsPublished };
}

interface PostingWrites {
  create(input: CreateJobPostingInput): Promise<{ jobId: string }>;
  save(viewer: JobPostingViewer, input: SaveJobPostingInput): Promise<{ version: number }>;
  publish(viewer: JobPostingViewer, input: PublishJobPostingInput): Promise<void>;
}

/**
 * Compose posting writes with people, visibility and brief changes. Each writer
 * uses a savepoint so callers can handle a typed refusal and keep the draft.
 * Only the outer commit releases hooks and best-effort notifications.
 */
export async function withJobPostingTransaction<T>(
  db: OuterDb,
  context: DisclosureContext,
  run: (tx: Transaction, writes: PostingWrites) => Promise<T>,
): Promise<T> {
  if ("rollback" in db) throw new Error("Posting operations require an outer database handle");
  const afterCommit: Array<() => unknown> = [];
  const result = await withTransaction(db, async (tx) =>
    run(tx, {
      async create(input) {
        const created = await writeCreation(tx, context, input, observesPosting(db));
        afterCommit.push(created.afterCommit);
        return { jobId: created.jobId };
      },
      async save(viewer, input) {
        const saved = await writeEdit(tx, context, viewer, input);
        afterCommit.push(() => saved.afterCommit(db));
        return { version: saved.version };
      },
      async publish(viewer, input) {
        const written = await writePublication(tx, context, viewer, input, observesPosting(db));
        const channels = defaultChannels();
        afterCommit.push(() => finishPublication(db, context, viewer, input, written, channels));
      },
    }),
  );
  for (const deliver of afterCommit) await deliver();
  return result;
}

/**
 * Publish (or re-publish) a live posting's `job_published` notification —
 * `publishJobPosting`'s notify step, exported as the retry path for a failed
 * dispatch. One notification goes to the actor, subject = the job,
 * `dedupeKey` =
 * `job_published:<jobId>:<publishedAt ISO>` — idempotent per publication
 * instant (a later unpublish→publish cycle is a new event). A draft
 * (unpublished) job publishes nothing. Runs inside `withTransaction`.
 */
export async function publishJobPublishedNotifications(
  db: AnyDb,
  context: DisclosureContext,
  input: { jobId: string; actorToken: string },
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  return await withTransaction(db, async (tx) => {
    const [job] = await tx
      .select({ publishedAt: jobs.publishedAt })
      .from(jobs)
      .where(and(eq(jobs.id, input.jobId), eq(jobs.organizationId, context.organizationId)))
      .limit(1);
    if (job === undefined) {
      throw new RangeError(`job ${input.jobId} does not exist in the context's organization`);
    }
    if (job.publishedAt === null) {
      return [];
    }
    return [
      await publishNotification(
        tx,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          kind: "job_published",
          organizationId: context.organizationId,
          recipientToken: input.actorToken,
          addressedTo: "staff",
          subject: { kind: "job", ref: input.jobId },
          dedupeKey: `job_published:${input.jobId}:${job.publishedAt.toISOString()}`,
          occurredAt: job.publishedAt,
        },
        channels,
      ),
    ];
  });
}

/**
 * Unpublish: clear `published_at` (the posting stays editable as a draft;
 * its chunks converge to zero on the next reindex). Same locking + version
 * check as publish; already-draft = no-op. The reindex enqueue rides the
 * same transaction.
 */
export async function unpublishJobPosting(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: PublishJobPostingInput,
): Promise<{ publishedAt: null }> {
  return await withTransaction(db, async (tx) => {
    const job = await loadJobAtVersion(tx, context, viewer, input.jobId, input.expectedVersion);
    if (job.publishedAt !== null) {
      await tx
        .update(jobs)
        .set({ publishedAt: null, updatedAt: sql`now()` })
        .where(eq(jobs.id, input.jobId));
      // The words only this posting listed leave the search band's
      // vocabulary (ADR-0242) in this transaction — the row is a draft as of
      // the UPDATE above, so the per-term census no longer counts it.
      await recountJobSkillTerms(tx, listedSkillNames(jobPostingSchema.parse(job.posting)));
      // Taken off the market: one outbox event in this transaction (ADR-0234).
      await appendJobPublicationEvent(tx, {
        jobId: input.jobId,
        organizationId: context.organizationId,
      });
    }
    // Visibility and the reindex enqueue must commit atomically.
    await enqueueJobInTx(tx, REINDEX_JOB_TASK, {
      organizationId: context.organizationId,
      jobId: input.jobId,
    });
    return { publishedAt: null };
  });
}

export interface DeleteDraftJobInput {
  jobId: string;
  /** The version the caller loaded — a later save means the draft is no longer the one just made. */
  expectedVersion: number;
}

/**
 * Delete a job that is off the market — the first product verb that removes a
 * `jobs` row: the undo of a duplicate's draft creation toast. A job
 * that was published and then withdrawn is deleted like any other draft. Its
 * own first publication date goes with the row, and its organization keeps the
 * record of its first publication (ADR-0082). One transaction: lock the
 * organization's row (the same visibility as every other write — an invisible
 * job answers `null`, no existence oracle), then refuse with zero writes
 * unless the row is still what the duplicate made — the version equals
 * `expectedVersion` ({@link JobPostingVersionConflictError}), `published_at`
 * is NULL and no candidacy or interest names the job
 * ({@link JobPostingRefusedError} `draft_in_use`). The dependent rows
 * (versions, brief, people) go with the FK cascades; the publication tombstone
 * trigger writes nothing for a URL that was never announced, and an
 * unpublished job has no chunks left once its last reindex has run, so there
 * is nothing to reindex. The row lock does not stop a candidacy or interest
 * from being inserted between the check and the DELETE. A candidate's interest
 * and a candidacy refuse an unpublished job; the staff side's `job_to_person`
 * interest does not, and `interests.job_id` carries no FK, so a staff interest
 * racing this transaction would survive as a row naming a deleted job —
 * recorded, not closed: the window is the undo toast's window (ADR-0138
 * rule 1) after the same organization's own duplicate.
 */
export async function deleteDraftJob(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: DeleteDraftJobInput,
): Promise<{ deleted: true } | null> {
  return await withTransaction(db, async (tx) => {
    const [job] = await tx
      .select({ id: jobs.id, publishedAt: jobs.publishedAt })
      .from(jobs)
      .where(
        and(
          eq(jobs.id, input.jobId),
          eq(jobs.organizationId, context.organizationId),
          jobVisibilityCondition(viewer),
        ),
      )
      .limit(1)
      .for("update");
    if (job === undefined) return null;
    const latest = await latestVersion(tx, input.jobId);
    if (latest !== input.expectedVersion) {
      throw new JobPostingVersionConflictError(input.expectedVersion, latest);
    }
    if (job.publishedAt !== null) {
      throw new JobPostingRefusedError("draft_in_use", "the posting has been published");
    }
    const [candidacy] = await tx
      .select({ id: candidacies.id })
      .from(candidacies)
      .innerJoin(requisitions, eq(candidacies.requisitionId, requisitions.id))
      .where(eq(requisitions.jobId, input.jobId))
      .limit(1);
    const [interest] = await tx
      .select({ jobId: interests.jobId })
      .from(interests)
      .where(eq(interests.jobId, input.jobId))
      .limit(1);
    if (candidacy !== undefined || interest !== undefined) {
      throw new JobPostingRefusedError(
        "draft_in_use",
        "a candidacy or interest already names this job",
      );
    }
    await tx.delete(jobs).where(eq(jobs.id, input.jobId));
    return { deleted: true as const };
  });
}

export interface SetJobAssigneeOnlyInput {
  jobId: string;
  assigneeOnly: boolean;
  /**
   * `persons.id` of the acting staff member — the web session's own identity
   * only. No MCP tool exists in either
   * direction: narrowing AND widening staff visibility are human-UI-only
   * verbs (the intent deny-list / standing-delegation grammar, ADR-0149).
   */
  actorPersonId: string;
}

/**
 * Check visibility under the row lock. Only active assignees may toggle this setting, and
 * enabling it requires an active owner so the job remains accessible. Staff visibility
 * does not change posting content and must never trigger reindexing (ADR-0149).
 */
export async function setJobAssigneeOnly(
  db: AnyDb,
  context: DisclosureContext,
  input: SetJobAssigneeOnlyInput,
): Promise<void> {
  if (!UUID_PATTERN.test(input.jobId) || !UUID_PATTERN.test(input.actorPersonId)) {
    throw new JobPostingRefusedError("job_not_found", "no such job in this organization");
  }
  await withTransaction(db, async (tx) => {
    const [job] = await tx
      .select({ id: jobs.id, assigneeOnly: jobs.assigneeOnly })
      .from(jobs)
      .where(
        and(
          eq(jobs.id, input.jobId),
          eq(jobs.organizationId, context.organizationId),
          jobStaffVisibilitySql({ personId: input.actorPersonId }),
        ),
      )
      .limit(1)
      .for("update");
    if (job === undefined) {
      throw new JobPostingRefusedError("job_not_found", "no such job in this organization");
    }

    // One EXISTS shape for both standing checks: an assignment row whose
    // person is still an active member (removal is DELETE, ADR-0091).
    const activeAssignmentWhere = (extra: SQL) =>
      and(
        eq(jobStaffAssignments.jobId, input.jobId),
        eq(jobStaffAssignments.organizationId, context.organizationId),
        extra,
      );
    const activeAssignmentExists = async (extra: SQL) => {
      const [row] = await tx
        .select({ id: jobStaffAssignments.id })
        .from(jobStaffAssignments)
        .innerJoin(
          orgMemberships,
          and(
            eq(orgMemberships.organizationId, jobStaffAssignments.organizationId),
            eq(orgMemberships.personId, jobStaffAssignments.personId),
          ),
        )
        .where(activeAssignmentWhere(extra))
        .limit(1);
      return row !== undefined;
    };

    if (!(await activeAssignmentExists(eq(jobStaffAssignments.personId, input.actorPersonId)))) {
      throw new JobPostingRefusedError(
        "not_assignee",
        "only one of this job's assignees can change its visibility",
      );
    }
    if (job.assigneeOnly === input.assigneeOnly) {
      return; // idempotent no-op — zero write
    }
    if (
      input.assigneeOnly &&
      !(await activeAssignmentExists(eq(jobStaffAssignments.role, "owner")))
    ) {
      throw new JobPostingRefusedError(
        "no_active_owner",
        "enabling assignee-only visibility requires at least one active owner",
      );
    }
    await tx
      .update(jobs)
      .set({ assigneeOnly: input.assigneeOnly, updatedAt: sql`now()` })
      .where(eq(jobs.id, input.jobId));
  });
}

/**
 * Refuse a posting write when the job reads as closed. The judgment uses `displayRequisitionState` over the
 * same facts every surface reads (raw seat + the ADR-0082 visibility fact + converted-candidacy EXISTS), so a
 * forged POST against a derivation-closed job gets the same `job_closed` the loader face shows. A missing
 * requisition row (Stage1 implicit seat), `open`, and `on_hold` stay writable; publish/unpublish are
 * deliberately NOT gated — re-publish is the derivation's only exit.
 */
async function requireWritableSeat(
  tx: Transaction,
  context: DisclosureContext,
  jobId: string,
): Promise<void> {
  const [row] = await tx
    .select({
      state: requisitions.state,
      publishedAt: jobs.publishedAt,
      hasConvertedHire: sql<boolean>`EXISTS (
        SELECT 1 FROM ${candidacies}
        WHERE ${candidacies.requisitionId} = ${requisitions.id}
          AND ${candidacies.organizationId} = ${context.organizationId}
          AND ${candidacies.state} = 'converted'
      )`,
    })
    .from(jobs)
    .leftJoin(
      requisitions,
      and(eq(requisitions.jobId, jobs.id), eq(requisitions.organizationId, context.organizationId)),
    )
    .where(and(eq(jobs.id, jobId), eq(jobs.organizationId, context.organizationId)))
    .limit(1);
  if (row === undefined) return; // invisible job — the caller's own guards decide.
  const display = displayRequisitionState({
    requisitionState: row.state ?? "open",
    published: row.publishedAt !== null,
    hasConvertedHire: row.hasConvertedHire,
  });
  if (isClosedRequisitionState(display)) {
    throw new JobPostingRefusedError(
      "job_closed",
      "this job reads as filled or closed (raw seat or derived display state)",
    );
  }
}

/**
 * Lock the organization's jobs row `FOR UPDATE`; a missing/cross-organization
 * job is a RangeError — and so is an `assignee_only` job the staff viewer
 * cannot see (ADR-0149): a forged write against an invisible job is
 * indistinguishable from one against a nonexistent id.
 */
async function lockJob(
  tx: Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  jobId: string,
) {
  const [job] = await tx
    .select({
      id: jobs.id,
      posting: jobs.posting,
      publishedAt: jobs.publishedAt,
      firstPublishedAt: jobs.firstPublishedAt,
      publicationHistoryKnown: jobs.publicationHistoryKnown,
    })
    .from(jobs)
    .where(
      and(
        eq(jobs.id, jobId),
        eq(jobs.organizationId, context.organizationId),
        jobVisibilityCondition(viewer),
      ),
    )
    .limit(1)
    .for("update");
  if (job === undefined) {
    throw new RangeError(`job ${jobId} does not exist in the context's organization`);
  }
  return job;
}

/**
 * The shared prologue of every posting write: lock the organization's
 * jobs row `FOR UPDATE`, then enforce optimistic concurrency — the latest
 * appended version must equal `expectedVersion`, else the typed
 * {@link JobPostingVersionConflictError}.
 */
async function loadJobAtVersion(
  tx: Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  jobId: string,
  expectedVersion: number,
) {
  const job = await lockJob(tx, context, viewer, jobId);
  const latest = await latestVersion(tx, jobId);
  if (latest !== expectedVersion) {
    throw new JobPostingVersionConflictError(expectedVersion, latest);
  }
  return job;
}

/**
 * Throw the typed gate error (with the unmet statutory item ids) unless the
 * posting is publishable — the statutory floor judged by the one pure
 * evaluator, nothing else.
 */
function assertPublishable(posting: JobPosting): void {
  const readiness = jobPostingPublishReadiness(posting);
  if (!readiness.ready) {
    throw new JobPostingNotPublishableError(
      readiness.items.filter((item) => !item.met).map((item) => item.id),
    );
  }
}

/**
 * The latest job version as a column of the statement that reads the `jobs`
 * row (0 when there is no version row). A save writes the posting and the
 * version row in one transaction, and under READ COMMITTED one statement sees
 * one snapshot, so a read taking both from this one statement gets a pair
 * from the same save. A second statement for the version could see a save
 * that committed after the first read the posting, and that stale posting
 * with the newer version would pass a save's version check. The save path
 * keeps {@link latestVersion}: it reads after taking the row lock that every
 * version writer holds.
 *
 * Every column is qualified by hand: a single-table select renders its
 * columns bare, and a bare `id` inside the subquery would bind to the version
 * table's own key.
 */
function jobRowLatestVersion(): SQL<number> {
  const column = (table: ReturnType<typeof sql.identifier>, name: string) =>
    sql`${table}.${sql.identifier(name)}`;
  const versions = sql.identifier(getTableName(jobVersions));
  const job = sql.identifier(getTableName(jobs));
  return sql<number>`(select coalesce(max(${column(versions, jobVersions.version.name)}), 0) from ${jobVersions} where ${column(versions, jobVersions.jobId.name)} = ${column(job, jobs.id.name)})`.mapWith(
    Number,
  );
}

/** Latest appended version for a job; 0 when no version row exists yet. */
async function latestVersion(tx: Transaction, jobId: string): Promise<number> {
  const [row] = await tx
    .select({ latest: max(jobVersions.version) })
    .from(jobVersions)
    .where(eq(jobVersions.jobId, jobId));
  return row?.latest ?? 0;
}
