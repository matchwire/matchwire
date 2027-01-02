import {
  jobExternalPublicationReadiness,
  jobPostingSchema,
  type PublicJobFace,
  type PublicJobPublication,
  publicJobFaceState,
  publicJobPath,
  publicJobPostingView,
  type RequisitionState,
} from "@matchwire/schema";
import { and, desc, eq, gte, type SQL, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import {
  jobExternalPublications as permission,
  jobs,
  jobVersions,
  organizations,
  requisitions,
} from "./schema";
import type { AnyDb, Transaction } from "./transaction";

/**
 * The ONE anonymous judgement of a job's public face (ADR-0082): no viewer,
 * no `DisclosureContext`, no session — the public page, the publication
 * outbox writer, the sitemap and the anonymous index read this and nothing
 * else, and never `jobs`, `job_external_publications` or `requisitions`
 * directly.
 *
 * The answer is a four-armed {@link PublicJobFace}, decided top-down; the
 * first arm that applies wins:
 *
 * 1. `absent` — a malformed id, no job, no permission row, a permission that
 *    is not `indexable` or carries a stop reason (withdrawn), a job with no
 *    version row, or content short of the readiness items
 *    (`jobExternalPublicationReadiness`, the pure schema judgement applied on
 *    the read side because no write choke enforces it). Every one of these is
 *    the same arm, so the page's 404 cannot tell the reasons apart and neither
 *    can a probe. Staff-side confidentiality (`assignee_only`, ADR-0149)
 *    enters NO arm: a confidential job that is published, permitted, in date
 *    and complete IS public.
 * 2. `closed` — the recruitment ended: the requisition is `filled` or
 *    `closed`, or the deadline passed — `valid_through <= statement_timestamp()`
 *    on the DB clock, the staff reader's own boundary (at the instant =
 *    expired). No worker sits between the fact and the answer.
 * 3. `paused` — the recruitment stands but takes nobody now: the employer
 *    took the job off the market (`published_at IS NULL`) after permitting it
 *    — the grant choke requires market publication, so a permitted draft is
 *    always a job that WAS public — or the requisition is `on_hold`.
 * 4. `public` — none of the above: the eligible model.
 *
 * A job with no requisition row is `open` (the Stage1 implicit seat, the
 * same `?? "open"` the job board reads). Readiness is judged before the
 * recruitment state on purpose: a closed job that never disclosed its address
 * has no title-and-name face to state, exactly as the mock folds
 * `!address` into the missing face before anything else.
 *
 * The judgement is ONE pure function over ONE row shape, {@link faceOfRow},
 * and every reader — the single-row read by id, the sitemap's set reads and
 * the index's page read — selects that same row shape and hands each row to
 * it. The set reads
 * narrow the rows first with a SQL prelude built from the judgement's own
 * column expressions (permitted ∧ published ∧ ¬expired ∧ seat open); the
 * prelude is an optimisation, never the truth: what it lets through is still
 * judged by `faceOfRow` (readiness and the stored document are TypeScript
 * judgements and cannot be spelled in SQL without a second truth, ADR-0082),
 * and it must never drop a row the judgement would call `public`.
 *
 * READ COMMITTED: the read sees every prior commit, so a close, a withdrawal
 * or a reached deadline is the new arm on the very next request with no
 * worker or cache between (the page serves `no-store`). A supplied
 * REPEATABLE READ transaction may retain older facts, like every reader here.
 */

/** Millisecond-precision UTC ISO text (`toISOString()`'s shape), projected before the driver's Date decoding. */
function utcInstant(value: SQL) {
  return sql<string | null>`to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

// The judgement's column expressions — spelled once, read by the row
// selection AND by the set reads' prelude, so the two cannot disagree.
const permitted = sql<boolean>`${permission.mode} = 'indexable' AND ${permission.stopReason} IS NULL`;
const published = sql<boolean>`${jobs.publishedAt} IS NOT NULL`;
// The deadline is judged on the DB clock in the same statement as the
// facts it judges — never on a caller clock, never by a sweep.
const expired = sql<boolean>`${permission.validThrough} <= statement_timestamp()`;

/** The ONE row shape the judgement reads. */
const FACE_ROW = {
  jobId: jobs.id,
  posting: jobs.posting,
  organizationName: organizations.name,
  published,
  permitted,
  expired,
  requisitionState: requisitions.state,
  originalPublishedAt: utcInstant(sql`${permission.originalPublishedAt}`),
  validThrough: utcInstant(sql`${permission.validThrough}`),
  // The latest advertised-conditions change: the newest version row of
  // this job. A published job always holds one (creation writes version
  // 1); the null arm below is the integrity fallback, not a path.
  postingUpdatedAt: utcInstant(
    sql`(SELECT max(${jobVersions.createdAt}) FROM ${jobVersions} WHERE ${jobVersions.jobId} = ${jobs.id})`,
  ),
  // The sitemap's `lastmod` material (ADR-0234 §5), selected with the face
  // so every reader shares ONE row shape; the judgement itself never reads it.
  lastmod: utcInstant(sql`${permission.contentUpdatedAt}`),
};

interface PublicJobFaceRow {
  jobId: string;
  posting: unknown;
  organizationName: string;
  published: boolean;
  permitted: boolean;
  expired: boolean;
  requisitionState: RequisitionState | null;
  originalPublishedAt: string | null;
  validThrough: string | null;
  postingUpdatedAt: string | null;
}

/** `jobs ⨝ organizations ⨝ job_external_publications ⟕ requisitions`, the judgement's one join over {@link FACE_ROW}. */
function faceRows(db: AnyDb | Transaction) {
  return db
    .select(FACE_ROW)
    .from(jobs)
    .innerJoin(organizations, eq(organizations.id, jobs.organizationId))
    .innerJoin(
      permission,
      and(eq(permission.jobId, jobs.id), eq(permission.organizationId, jobs.organizationId)),
    )
    .leftJoin(
      requisitions,
      and(eq(requisitions.jobId, jobs.id), eq(requisitions.organizationId, jobs.organizationId)),
    );
}

/**
 * The pure judgement: one selected row (or none) to its four-armed face.
 * Every reader — by id, or the sitemap's set reads — ends here, so the
 * sitemap cannot list a job the page would not serve, nor the reverse.
 */
function faceOfRow(row: PublicJobFaceRow | undefined): PublicJobFace {
  if (row === undefined || !row.permitted) return { kind: "absent" };
  // The indexable CHECK makes both dates non-null; a version-less job states
  // no last-change instant, so it has no complete public model to serve.
  if (
    row.originalPublishedAt === null ||
    row.validThrough === null ||
    row.postingUpdatedAt === null
  ) {
    return { kind: "absent" };
  }
  // A stored document the contract cannot read has no public face to state
  // — the same bare arm as short content, never a thrown error inside a
  // choke's transaction (the outbox writer reads this judgement there).
  const parsed = jobPostingSchema.safeParse(row.posting);
  if (!parsed.success) return { kind: "absent" };
  const posting = parsed.data;
  if (!jobExternalPublicationReadiness(posting).ready) return { kind: "absent" };
  // Only the display name follows a rename. Judge eligibility on the saved document.
  posting.hiringOrganization.name = row.organizationName;
  const state: RequisitionState = row.requisitionState ?? "open";
  const hasRecruitmentEnded = state === "filled" || state === "closed" || row.expired;
  if (hasRecruitmentEnded) {
    return publicJobFaceState("closed", row.jobId, posting);
  }
  if (!row.published || state === "on_hold") {
    return publicJobFaceState("paused", row.jobId, posting);
  }
  return {
    kind: "public",
    publication: {
      jobId: row.jobId,
      view: publicJobPostingView(posting),
      originalPublishedAt: row.originalPublishedAt,
      validThrough: row.validThrough,
      postingUpdatedAt: row.postingUpdatedAt,
    },
  };
}

export async function getPublicJobFace(
  db: AnyDb | Transaction,
  jobId: string,
): Promise<PublicJobFace> {
  // A malformed id is a nonexistent job: no round-trip, no cast error, no oracle.
  if (!UUID_PATTERN.test(jobId)) return { kind: "absent" };
  const [row] = await faceRows(db).where(eq(jobs.id, jobId)).limit(1);
  return faceOfRow(row);
}

/**
 * The eligible model, or `null` — the `public` arm of {@link getPublicJobFace}
 * and nothing else. The page's body, the structured data and the sitemap's
 * membership read this; every other arm is one `null` here, so a caller that
 * cannot draw a stated face still cannot tell the reasons apart.
 */
export async function getPublicJobPublication(
  db: AnyDb | Transaction,
  jobId: string,
): Promise<PublicJobPublication | null> {
  const face = await getPublicJobFace(db, jobId);
  return face.kind === "public" ? face.publication : null;
}

/**
 * The set reads' SQL prelude: the judgement's own column expressions,
 * conjoined — permitted ∧ published ∧ ¬expired ∧ the seat open (a missing
 * seat row is `open`, the same `coalesce` the judgement applies). It narrows
 * the scan; it never decides. A row it lets through is still handed to
 * {@link faceOfRow}, and a row it drops is one the judgement would never
 * call `public` (every conjunct is a `public`-arm precondition).
 */
const ELIGIBLE_PRELUDE = sql`${permitted} AND ${published} AND NOT ${expired}
  AND coalesce(${requisitions.state}, 'open') = 'open'`;

function requirePositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer, got ${String(value)}`);
  }
}

/**
 * The sitemap index's boundaries: the first `jobs.id` of every
 * `pageSize`-sized window over the prelude's set in `jobs.id` order, from
 * one statement (`row_number()` over the ordered set). `[]` when the set is
 * empty — an empty index states an empty set, never a fabricated count.
 *
 * Boundaries are keyset keys (ADR-0100: never an offset): a page is "at most
 * `limit` rows at or after this id", so a set that moved between the index
 * read and the page read still yields a contiguous window of TODAY's set
 * from that key — a job that fell into the next window is back on the next
 * index read. Until that read, boundaries taken before the move are off by
 * one row where the set moved: when a job leaves, the window behind it
 * slides forward and ends on the next boundary's job, so two adjacent pages
 * both carry that one job; when a job joins, the window's last job is pushed
 * out and is on no page. The prelude alone decides the boundaries, so a
 * window may hold fewer than `pageSize` public rows (a row the judgement
 * calls `absent` occupies an ordinal but reaches no page); the union of the
 * pages is still exactly the public set, which is the identity the sitemap
 * promises.
 */
export async function listPublicJobSitemapBoundaries(
  db: AnyDb | Transaction,
  input: { pageSize: number },
): Promise<string[]> {
  requirePositiveInteger("pageSize", input.pageSize);
  const eligible = faceRows(db).where(ELIGIBLE_PRELUDE).as("eligible");
  const numbered = db
    .select({
      jobId: eligible.jobId,
      ordinal: sql<number>`row_number() OVER (ORDER BY ${eligible.jobId})`.as("ordinal"),
    })
    .from(eligible)
    .as("numbered");
  const rows = await db
    .select({ jobId: numbered.jobId })
    .from(numbered)
    .where(sql`(${numbered.ordinal} - 1) % ${input.pageSize}::int = 0`)
    .orderBy(numbered.jobId);
  return rows.map((row) => row.jobId);
}

/** One sitemap `<url>`: the page's path and the truthful `lastmod`, or none. */
export interface PublicJobSitemapEntry {
  jobId: string;
  /** The public page's app-relative path — `publicJobPath`, the one home the page's canonical joins too. */
  publicPath: string;
  /**
   * `job_external_publications.content_updated_at` as millisecond UTC ISO
   * text — the instant the outbox writer last recorded an `updated` event
   * (the public body or the public state last changed, ADR-0234 §5); a
   * read, a deploy, a confidentiality flip or a brief edit never moves it.
   * `null` for a grant that predates the ledger (no `updated` ever written):
   * the sitemap then states no `<lastmod>` rather than a fabricated one.
   */
  lastmod: string | null;
}

/**
 * One sitemap page: at most `limit` rows of the prelude's set at
 * or after `fromJobId` in `jobs.id` order — one statement, one snapshot —
 * each judged by {@link faceOfRow}, the `public` ones projected to
 * {@link PublicJobSitemapEntry}. A key past the set's tail, or an empty set,
 * is `[]`. A malformed key is a `RangeError` for the route to turn into its
 * 404; the size ceiling is the caller's (`JOBS_SITEMAP_PAGE_SIZE` in the web
 * app owns the 50,000-URL / 50 MB arithmetic).
 */
export async function listPublicJobSitemapPage(
  db: AnyDb | Transaction,
  input: { fromJobId: string; limit: number },
): Promise<PublicJobSitemapEntry[]> {
  if (!UUID_PATTERN.test(input.fromJobId)) {
    throw new RangeError("fromJobId must be a UUID");
  }
  requirePositiveInteger("limit", input.limit);
  const rows = await faceRows(db)
    .where(and(ELIGIBLE_PRELUDE, gte(jobs.id, input.fromJobId)))
    .orderBy(jobs.id)
    .limit(input.limit);
  return rows.flatMap((row) =>
    faceOfRow(row).kind === "public"
      ? [{ jobId: row.jobId, publicPath: publicJobPath(row.jobId), lastmod: row.lastmod }]
      : [],
  );
}

/** One page of the anonymous index: the `public` models of the page, and the size of the whole public set. */
export interface PublicJobIndexPage {
  items: PublicJobPublication[];
  /** The number of jobs the judgement calls `public` — the set the pages divide, never the prelude's count. */
  total: number;
}

function requireNonNegativeInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer, got ${String(value)}`);
  }
}

/**
 * One page of the anonymous job index: the prelude's set in listing order —
 * `original_published_at DESC, jobs.id DESC`, the same publication date the public page
 * states, newest first — every row judged by {@link faceOfRow}, the `public`
 * ones counted as `total` and the `limit` of them from `offset` returned as
 * their model. Only a person turns these pages, so the read is offset-shaped
 * (ADR-0100). The sitemap's `jobs.id` order is for machines; this order a
 * person can be told.
 *
 * ONE statement reads the whole prelude set, and the count and the page come
 * from those same judged rows: `total` is never the SQL's count (the
 * judgement may call a prelude row `absent` — short content, an unreadable
 * document, a version-less job), every page but the last holds exactly
 * `limit` items, and the range a face states above the list cannot disagree
 * with the list below it. The cost follows the size of the set, not the depth
 * of the page.
 *
 * An `offset` at or past `total` is an empty page with the true `total`. A
 * negative or non-integer `offset` and a non-positive `limit` are
 * `RangeError`s. The page size is the caller's.
 */
export async function listPublicJobIndexPage(
  db: AnyDb | Transaction,
  input: { offset: number; limit: number },
): Promise<PublicJobIndexPage> {
  requireNonNegativeInteger("offset", input.offset);
  requirePositiveInteger("limit", input.limit);
  const rows = await faceRows(db)
    .where(ELIGIBLE_PRELUDE)
    .orderBy(desc(permission.originalPublishedAt), desc(jobs.id));
  const publications = rows.flatMap((row) => {
    const face = faceOfRow(row);
    return face.kind === "public" ? [face.publication] : [];
  });
  return {
    items: publications.slice(input.offset, input.offset + input.limit),
    total: publications.length,
  };
}
