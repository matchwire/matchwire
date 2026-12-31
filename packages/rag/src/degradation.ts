import {
  type AnyDb,
  chunks as chunksTable,
  jobs,
  hasMatchRankingsForSource,
  persons,
  type Transaction,
  withTransaction,
} from "@matchwire/db";
import { and, eq, isNotNull } from "drizzle-orm";

/**
 * Empty-result degradation probe: called only when a match call
 * returned `[]`, it derives at read time whether that emptiness is the
 * temporary "index not built yet" state (`index_pending`), the temporary
 * "indexed but the stored ranking is not computed yet" state
 * (`precompute_pending`), or a genuine no-match / nothing-to-show
 * (undefined — never an error). The engine's signatures, return shapes, and
 * `MATCH_RANKER_VERSION` are untouched (ADR-0072 reversible layer); this is
 * a separate read-out beside it.
 *
 * Three signals, all derived from facts the viewer can already see (the
 * disclosure invariant — no existence oracle), read in this order so the
 * earliest cause wins:
 *
 * - CORPUS: at least one viewer-visible counterpart document exists (a
 *   published job / a person in the shared marketplace) but ZERO of those
 *   documents have indexed
 *   chunks — the whole opposite corpus is pending. Source-independent, so an
 *   unknown and a real source id keep producing the same answer.
 * - SOURCE: the viewer-visible source document itself (the person's profile /
 *   the organization's job) exists but has ZERO chunks. Evaluated only when the
 *   source row is visible to the viewer — an unknown id skips
 *   this signal entirely rather than revealing anything.
 * - PRECOMPUTE: the counterpart corpus exists and is indexed, the visible
 *   source has chunks, and yet the source's stored forward ranking
 *   (`match_rankings`, ADR-0072) holds ZERO rows — the serve reads that table
 *   and nothing else, so an un-computed table is an empty answer that the
 *   worker's next recompute will fill. A computed-but-empty table is the same
 *   fact from here (an indexed counterpart corpus always ranks something, so
 *   that state is a residue of deleted counterparts, and the next full
 *   recompute clears it); with NO counterpart corpus the probe says nothing,
 *   because an empty table is then the honest answer. Same visibility gate as
 *   SOURCE.
 *
 * A backend embedding outage never surfaces here by name: reindex failures
 * leave chunks unwritten, which is `index_pending` in the deliberate
 * taxonomy; `embeddings_unavailable` would be an additive enum
 * extension later).
 */

/**
 * Direction vocabulary: person → jobs (`personId`), job → persons
 * (`jobId`), and the similarity lane's person → persons
 * (`referencePersonId`) — the last probes the RESUME corpus as the
 * counterpart, because a `personId` probe would consult the JOB index and
 * report a pending job index as a similarity degradation (a wrong-corpus
 * false positive observed on a job-index-less database).
 */
export type MatchDegradationInput =
  | { personId: string }
  /** A job belongs to one organization, which determines what its staff may see. */
  | { organizationId: string; jobId: string }
  | { referencePersonId: string };

/** The probe's non-empty answers; `undefined` = genuine empty, show the normal copy. */
export interface MatchDegradationSignal {
  reason: "index_pending" | "precompute_pending";
}

const INDEX_PENDING: MatchDegradationSignal = { reason: "index_pending" };
const PRECOMPUTE_PENDING: MatchDegradationSignal = { reason: "precompute_pending" };

/** True when the query yielded at least one row (EXISTS via LIMIT 1). */
function exists(rows: unknown[]): boolean {
  return rows.length > 0;
}

/**
 * Classify an EMPTY match result: `{ reason: "index_pending" }` when the
 * index is demonstrably not ready, `{ reason: "precompute_pending" }` when
 * the index is ready but the source's stored ranking is not, `undefined` for
 * a genuine no-match. Call it only on the empty path — the non-empty path
 * must stay cost- and behavior-identical.
 */
export async function matchDegradation(
  db: AnyDb,
  input: MatchDegradationInput,
): Promise<MatchDegradationSignal | undefined> {
  return await withTransaction(db, async (tx) => {
    // The organization rides the EMPLOYER arm of the input, because that is
    // the only arm that has one: a job is its organization's, a person's
    // market is the whole install (ADR-0070).
    if ("personId" in input) return await probeJobsForPerson(tx, input.personId);
    if ("jobId" in input) return await probePersonsForJob(tx, input.organizationId, input.jobId);
    return await probePersonsForPerson(tx, input.referencePersonId);
  });
}

/**
 * Direction person → jobs: counterpart = the MARKET's published postings —
 * every employer's, matching the population `matchJobsForPerson` proposes
 * from. The function takes no organization on purpose: it has nothing to
 * narrow by, which is what makes the absence unrestorable. Narrowing only
 * the existence half (the indexed half below never had an organization
 * predicate) used to make the two halves disagree — an anchor organization
 * with no published posting skipped the corpus signal entirely and reported
 * a genuine no-match while the market's index was still building.
 */
async function probeJobsForPerson(
  tx: Transaction,
  personId: string,
): Promise<MatchDegradationSignal | undefined> {
  const counterpartExists = exists(
    await tx.select({ id: jobs.id }).from(jobs).where(isNotNull(jobs.publishedAt)).limit(1),
  );
  if (counterpartExists) {
    const counterpartIndexed = exists(
      await tx
        .select({ id: chunksTable.id })
        .from(chunksTable)
        .innerJoin(jobs, eq(jobs.id, chunksTable.ownerId))
        .where(and(eq(chunksTable.source, "job"), isNotNull(jobs.publishedAt)))
        .limit(1),
    );
    if (!counterpartIndexed) return INDEX_PENDING;
  }

  // SOURCE signal — only for a visible person; an
  // unknown id skips it (disclosure invariant, no oracle).
  const sourceVisible = exists(
    await tx.select({ id: persons.id }).from(persons).where(eq(persons.id, personId)).limit(1),
  );
  if (sourceVisible) {
    const sourceIndexed = exists(
      await tx
        .select({ id: chunksTable.id })
        .from(chunksTable)
        .where(and(eq(chunksTable.ownerType, "person"), eq(chunksTable.ownerId, personId)))
        .limit(1),
    );
    if (!sourceIndexed) return INDEX_PENDING;
    // PRECOMPUTE signal — the same visibility gate; only where a counterpart
    // corpus exists to be ranked at all.
    if (counterpartExists && !(await rankingStored(tx, "person_to_job", personId))) {
      return PRECOMPUTE_PENDING;
    }
  }
  return undefined;
}

/** Whether the source's stored forward ranking holds at least one row (one `LIMIT 1` read). */
async function rankingStored(
  tx: Transaction,
  direction: "person_to_job" | "job_to_person",
  sourceId: string,
): Promise<boolean> {
  return await hasMatchRankingsForSource(tx, { direction, sourceId });
}

/**
 * Compute both signals from facts the viewer may see. Skip the source signal for unknown
 * reference IDs so the response cannot reveal which people exist.
 */
async function probePersonsForPerson(
  tx: Transaction,
  referencePersonId: string,
): Promise<MatchDegradationSignal | undefined> {
  const counterpartExists = exists(await tx.select({ id: persons.id }).from(persons).limit(1));
  if (counterpartExists) {
    const counterpartIndexed = exists(
      await tx
        .select({ id: chunksTable.id })
        .from(chunksTable)
        .innerJoin(persons, eq(persons.id, chunksTable.ownerId))
        .where(eq(chunksTable.source, "resume"))
        .limit(1),
    );
    if (!counterpartIndexed) return INDEX_PENDING;
  }

  // SOURCE signal — only for a visible reference person; an unknown id
  // skips it (disclosure invariant, no oracle).
  const sourceVisible = exists(
    await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.id, referencePersonId))
      .limit(1),
  );
  if (sourceVisible) {
    const sourceIndexed = exists(
      await tx
        .select({ id: chunksTable.id })
        .from(chunksTable)
        .where(and(eq(chunksTable.ownerType, "person"), eq(chunksTable.ownerId, referencePersonId)))
        .limit(1),
    );
    if (!sourceIndexed) return INDEX_PENDING;
  }
  return undefined;
}

/** Direction job → persons: counterpart = the marketplace's persons (the engine's own corpus). */
async function probePersonsForJob(
  tx: Transaction,
  organizationId: string,
  jobId: string,
): Promise<MatchDegradationSignal | undefined> {
  const counterpartExists = exists(await tx.select({ id: persons.id }).from(persons).limit(1));
  if (counterpartExists) {
    const counterpartIndexed = exists(
      await tx
        .select({ id: chunksTable.id })
        .from(chunksTable)
        .innerJoin(persons, eq(persons.id, chunksTable.ownerId))
        .where(eq(chunksTable.source, "resume"))
        .limit(1),
    );
    if (!counterpartIndexed) return INDEX_PENDING;
  }

  // SOURCE signal — only for the organization's own job (staff can already see it).
  const sourceVisible = exists(
    await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.id, jobId), eq(jobs.organizationId, organizationId)))
      .limit(1),
  );
  if (sourceVisible) {
    const sourceIndexed = exists(
      await tx
        .select({ id: chunksTable.id })
        .from(chunksTable)
        .where(and(eq(chunksTable.ownerType, "job"), eq(chunksTable.ownerId, jobId)))
        .limit(1),
    );
    if (!sourceIndexed) return INDEX_PENDING;
    if (counterpartExists && !(await rankingStored(tx, "job_to_person", jobId))) {
      return PRECOMPUTE_PENDING;
    }
  }
  return undefined;
}
