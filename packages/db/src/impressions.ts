import { createHash } from "node:crypto";
import {
  type DisclosureContext,
  FIT_EXPOSURE_SURFACES,
  type ImpressionInput,
  impressionInputSchema,
  JOB_FIT_REJUDGE_MAX_ATTEMPTS,
  JOB_FIT_REJUDGE_TASK,
  jobFitRejudgeJobKey,
} from "@matchwire/schema";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { type PairWindow, pairWindowOrder } from "./pair-window";
import { compareJobIdsForRejudge, enqueueJobInTx } from "./queue";
import { type Impression, impressions, jobs, persons } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The impressions seam is the one choke point every exposure log flows
 * through (the `publishNotification`/`postMessage` precedent). The row format
 * is the capture layer's (ADR-0064), gated by `impressionInputSchema` at the
 * boundary; nothing else may write
 * `impressions`.
 */

export type { ImpressionInput };

/**
 * Append impression rows — the single writer for the `impressions` capture
 * table. Validates EVERY row first (one malformed row → throw, nothing
 * written), then inserts them all in ONE `withTransaction` transaction: exposure
 * is either fully logged or not logged at all, never half-logged. Accepts any
 * Drizzle node-postgres database so callers can pass `getDb()` or a test
 * database.
 */
export async function recordImpressions(
  db: AnyDb,
  context: DisclosureContext | null,
  rows: ImpressionInput[],
): Promise<Impression[]> {
  return await withTransaction(db, async (tx) => recordImpressionsCore(tx, context, rows));
}

/**
 * The impressions writer seam — {@link recordImpressions} in production;
 * tests inject a failing writer to prove exposure-or-fail.
 */
export type RecordImpressionsFn = (
  db: AnyDb,
  context: DisclosureContext | null,
  rows: ImpressionInput[],
) => Promise<unknown>;

export interface RecordShownImpressionsDeps {
  /** The impressions writer. Default {@link recordImpressions}. */
  recordImpressions?: RecordImpressionsFn;
}

/** One shown list for {@link recordShownImpressions}: what, where, ranked by whom. */
export interface ShownImpressionsInput {
  /** The viewing person's `subject_token` (never `persons.id`). */
  viewerToken: string;
  /** What kind of item the refs are (`itemRef` = job id or person `subject_token`). */
  itemKind: ImpressionInput["itemKind"];
  /** Where the list was shown (e.g. `"web:candidate-browse"`). */
  surface: string;
  /** Identifier of the ranking pipeline that produced the order. */
  rankerVersion: string;
  /** The shown refs IN DISPLAY ORDER — array order is the logged rank. */
  refs: readonly string[];
}

/**
 * The shared "shown list" exposure log: the ADR-0072 observed-exposure
 * block of a list shown without a score — `setHash` = sha256 hex of `refs.join("\n")`,
 * 0-based contiguous ranks in array order, `provenance: "observed"`, one
 * shared `occurredAt`, no score (recency/band rankers score nothing). All
 * rows land in ONE {@link recordImpressions} call (exposure-or-fail: a
 * failed write rejects, and the caller must not return the list); an empty
 * `refs` writes nothing and returns normally. Score/context-carrying lanes
 * (the rag seams) keep their own richer blocks — this helper is the
 * score-free presentation-boundary shape.
 */
export async function recordShownImpressions(
  db: AnyDb,
  context: DisclosureContext | null,
  input: ShownImpressionsInput,
  deps: RecordShownImpressionsDeps = {},
): Promise<void> {
  if (input.refs.length === 0) return;
  const record = deps.recordImpressions ?? recordImpressions;
  const setHash = createHash("sha256").update(input.refs.join("\n")).digest("hex");
  const occurredAt = new Date();
  await record(
    db,
    context,
    input.refs.map((itemRef, rank) => ({
      viewerToken: input.viewerToken,
      itemKind: input.itemKind,
      itemRef,
      surface: input.surface,
      rank,
      setHash,
      rankerVersion: input.rankerVersion,
      provenance: "observed" as const,
      occurredAt,
    })),
  );
}

/**
 * The tx-composable core of {@link recordImpressions} — same Zod gate (one
 * malformed row → throw, nothing written), same organization derivation (see
 * {@link jobOwnersOf}), riding the CALLER's `withTransaction` transaction. Exists so
 * a composite writer such as the match draw (`match-round.ts`), which records
 * the exposure in the transaction that writes the cards, keeps `recordImpressions`
 * the single `impressions` writer (ADR-0072, the ADR-0084
 * `recordInterestCore` pattern) without forking its semantics.
 */
export async function recordImpressionsCore(
  tx: Transaction,
  context: DisclosureContext | null,
  rows: ImpressionInput[],
): Promise<Impression[]> {
  const parsed = rows.map((row) => impressionInputSchema.parse(row));
  if (parsed.length === 0) return [];
  const jobOwners = await jobOwnersOf(tx, parsed);
  const values = parsed.flatMap((row) => {
    // Gated on `itemKind` rather than on the map alone: `jobOwners` is
    // keyed by `item_ref`, which is a job id for job rows and a subject
    // token for person rows. Both are uuids, so a lookup without this
    // arm would rest on those spaces never colliding.
    const organizationId =
      row.itemKind === "job"
        ? (jobOwners.get(row.itemRef) ?? context?.organizationId)
        : viewingOrganizationOf(row, context);
    // Only the vanished-job edge under an organization-less reader reaches
    // `undefined`: the row is unattributable, so it is DROPPED rather than
    // filed under someone (see {@link jobOwnersOf}).
    return organizationId === undefined
      ? []
      : [{ ...row, organizationId, score: row.score ?? null, context: row.context ?? null }];
  });
  if (values.length === 0) return [];
  const inserted = await tx.insert(impressions).values(values).returning();
  // A match-surface person exposure is the second half of the fit-scan pair
  // universe: the moment a row `listRecentMatchExposurePairs`
  // resolves — person kind, one of the company's matched-candidates surfaces
  // (the room rail, the home and Decisions tab, the representative
  // AI's read), an engine-stamped uuid `context.jobId` — is written, re-judge
  // that job's fit reports in the SAME transaction (exposure-or-fail: a
  // failed enqueue fails the whole write). One enqueue per distinct
  // (organization, job), folded further across calls by jobKey.
  const rejudgeTargets = new Map<string, { organizationId: string; jobId: string }>();
  for (const row of inserted) {
    if (row.itemKind !== "person" || !isFitExposureSurface(row.surface)) continue;
    const impressionContext = row.context;
    const isContextRecord =
      typeof impressionContext === "object" &&
      impressionContext !== null &&
      !Array.isArray(impressionContext);
    const jobId = isContextRecord
      ? (impressionContext as Record<string, unknown>).jobId
      : undefined;
    if (typeof jobId !== "string" || !UUID_PATTERN.test(jobId)) continue;
    rejudgeTargets.set(`${row.organizationId} ${jobId}`, {
      organizationId: row.organizationId,
      jobId,
    });
  }
  // The home and the Decisions tab draw several jobs' cards in one write, so
  // one transaction now takes several job keys — each an upsert on the same
  // queue row another writer may hold. This writer and `consent.ts` take
  // them in `compareJobIdsForRejudge` order, so the two can never hold each
  // other's next key; the compound writers (`interests.ts`,
  // `interview-slots.ts`) name their own job to the consent seam, which
  // takes the union in the same order. Person rows of one write share the
  // viewing organization, so the job id alone orders the keys.
  const ordered = [...rejudgeTargets.values()].sort((a, b) =>
    compareJobIdsForRejudge(a.jobId, b.jobId),
  );
  for (const target of ordered) {
    await enqueueJobInTx(tx, JOB_FIT_REJUDGE_TASK, target, {
      maxAttempts: JOB_FIT_REJUDGE_MAX_ATTEMPTS,
      jobKey: jobFitRejudgeJobKey(target.jobId),
    });
  }
  return inserted;
}

/** Whether a surface's person rows belong to the fit-scan pair universe. */
function isFitExposureSurface(surface: string): boolean {
  return (FIT_EXPOSURE_SURFACES as readonly string[]).includes(surface);
}

/**
 * A PERSON impression's owner is always the employer who was looking — a
 * candidate never gets shown persons — so an organization-less reader here
 * is a wiring bug, not an edge. Fail loud instead of dropping the exposure.
 */
function viewingOrganizationOf(row: ImpressionInput, context: DisclosureContext | null): string {
  if (context === null) {
    throw new Error(`a ${row.itemKind} impression needs the viewing organization (ADR-0072)`);
  }
  return context.organizationId;
}

/**
 * Attribute a displayed job to its owning organization. Candidates have no organization
 * and may browse multiple employers in one request. Using the viewer's organization would
 * misattribute impressions.
 */
async function jobOwnersOf(
  tx: Transaction,
  rows: readonly ImpressionInput[],
): Promise<Map<string, string>> {
  const jobIds = [
    ...new Set(rows.filter((row) => row.itemKind === "job").map((row) => row.itemRef)),
  ];
  if (jobIds.length === 0) return new Map();
  const owners = await tx
    .select({ id: jobs.id, organizationId: jobs.organizationId })
    .from(jobs)
    .where(inArray(jobs.id, jobIds));
  return new Map(owners.map((row) => [row.id, row.organizationId]));
}

/**
 * The (person × job) pairs an organization's staff was recently SHOWN on any
 * of the given person-serving match surfaces — the exposure-driven half of the fit-report
 * scan. The scan uses these views to prepare reports for the next visit.
 *
 * Resolves the pair from the log itself: `item_ref` is the shown person's
 * `subject_token` (joined back to `persons.id` — the
 * `persons.subject_token` join), and the served job comes
 * from the engine-stamped `context.jobId` (the person direction writes it
 * beside `explanation`; rows logged before that stamp existed simply do not
 * resolve and are skipped — the universe converges forward). Distinct
 * pairs — a pair shown on several surfaces is one pair, and `limit` is one
 * ceiling over the union, never per surface — newest exposure first, bounded
 * by `limit` (ADR-0100). An empty surface set reads no pair. A read of an
 * append-only capture table — no impression is emitted for reading a log.
 */
export async function listRecentMatchExposurePairs(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: PairWindow & { surfaces: readonly string[]; since: Date; jobId?: string },
): Promise<{ personId: string; jobId: string }[]> {
  if (!Number.isInteger(input.limit) || input.limit < 1) {
    throw new RangeError("limit must be a positive integer");
  }
  if (input.surfaces.length === 0) return [];
  const stamp = sql<string>`${impressions.context} ->> 'jobId'`;
  // Group every spelling of the same UUID before counting pairs.
  const jobIdExpr = sql<string>`lower(${stamp})`;
  return await db
    .select({
      personId: persons.id,
      jobId: jobIdExpr,
    })
    .from(impressions)
    .innerJoin(persons, eq(persons.subjectToken, impressions.itemRef))
    .where(
      and(
        eq(impressions.organizationId, context.organizationId),
        inArray(impressions.surface, [...input.surfaces]),
        eq(impressions.itemKind, "person"),
        gt(impressions.occurredAt, input.since),
        sql`${jobIdExpr} ~ ${UUID_PATTERN.source}`,
        input.jobId === undefined ? undefined : eq(jobIdExpr, input.jobId.toLowerCase()),
      ),
    )
    .groupBy(persons.id, jobIdExpr)
    .orderBy(
      pairWindowOrder(sql`max(${impressions.occurredAt}) DESC, ${persons.id}, ${jobIdExpr}`, input),
    )
    .limit(input.limit);
}
