import {
  type MatchRankingEvidence,
  type MatchRankingRowInput,
  matchRankingEvidenceSchema,
  matchRankingRowInputSchema,
} from "@matchwire/schema";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { jobs, matchRankings } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The ONLY writers and readers of `match_rankings` (ADR-0101-registered,
 * ADR-0072): the precomputed forward ranking of one SOURCE — a person's top
 * jobs or a job's top persons — stored as derived material, never as a cache
 * and never as capture (serving still records every shown row through
 * `recordImpressions`; nothing here writes `impressions`).
 *
 * A source's table is replaced WHOLE: delete the source's rows, insert the
 * new set, one transaction — so a counterpart that fell out of the ranking
 * leaves no residue (an upsert would keep it), a mid-way failure leaves the
 * previous table standing, and the same input twice leaves the same rows.
 * Every row is Zod-parsed and the set rules (distinct counterparts, ranks a
 * permutation of `0..n-1`) checked BEFORE the transaction, so one bad row
 * writes nothing. `organization_id` is never an input: it is the owning
 * organization of the row's job, resolved from `jobs` inside the same
 * transaction, so a caller cannot mis-attribute a row.
 */

export type MatchRankingDirection = "person_to_job" | "job_to_person";

/**
 * Whose ranking: `person_to_job` names a person (`sourceId` = persons.id,
 * counterparts are jobs); `job_to_person` names a job (`sourceId` = jobs.id,
 * counterparts are persons).
 */
export interface MatchRankingSource {
  direction: MatchRankingDirection;
  sourceId: string;
}

/** One stored ranking row, `sections` already parsed. */
export interface MatchRankingRow {
  id: string;
  direction: MatchRankingDirection;
  organizationId: string;
  personId: string;
  jobId: string;
  rank: number;
  forwardScore: number;
  fusedScore: number;
  rankingCount: number;
  retrievers: MatchRankingRowInput["retrievers"];
  sections: MatchRankingEvidence["sections"];
  profileVersion: number | null;
  jobVersion: number | null;
  rankerVersion: string;
  computedAt: Date;
}

const assertUuid = (name: string, value: string): void => {
  if (!UUID_PATTERN.test(value)) throw new RangeError(`${name} ${value} is not a UUID`);
};

/**
 * Postgres compares and returns uuids in lowercase, so every id this module
 * keys a Map on or compares is folded to that canonical spelling first — an
 * upper-cased caller id must neither slip past the duplicate check nor miss
 * the job it names.
 */
const canonicalUuid = (name: string, value: string): string => {
  assertUuid(name, value);
  return value.toLowerCase();
};

const reverseOf = (direction: MatchRankingDirection): MatchRankingDirection =>
  direction === "person_to_job" ? "job_to_person" : "person_to_job";

const sourceColumn = (direction: MatchRankingDirection) =>
  direction === "person_to_job" ? matchRankings.personId : matchRankings.jobId;

const counterpartColumn = (direction: MatchRankingDirection) =>
  direction === "person_to_job" ? matchRankings.jobId : matchRankings.personId;

const selection = {
  id: matchRankings.id,
  direction: matchRankings.direction,
  organizationId: matchRankings.organizationId,
  personId: matchRankings.personId,
  jobId: matchRankings.jobId,
  rank: matchRankings.rank,
  forwardScore: matchRankings.forwardScore,
  fusedScore: matchRankings.fusedScore,
  rankingCount: matchRankings.rankingCount,
  retrievers: matchRankings.retrievers,
  sections: matchRankings.sections,
  profileVersion: matchRankings.profileVersion,
  jobVersion: matchRankings.jobVersion,
  rankerVersion: matchRankings.rankerVersion,
  computedAt: matchRankings.computedAt,
};

type SelectedRow = Omit<MatchRankingRow, "sections"> & { sections: unknown };

/** Parse on the way OUT too (the `job-fit-reports.ts` posture): a drifted stored payload never reaches a reader. */
const toRow = (row: SelectedRow): MatchRankingRow => ({
  ...row,
  sections: matchRankingEvidenceSchema.parse({ sections: row.sections }).sections,
});

/**
 * Check the SET rules a parsed row list must satisfy — beyond what each row's
 * own schema can see: no counterpart twice, and ranks that are exactly the
 * permutation `0..n-1` (a forward ranking has no gaps and no ties).
 */
function assertRankingSet(rows: readonly MatchRankingRowInput[]): void {
  const counterparts = new Set<string>();
  for (const row of rows) {
    // Ids arrive canonical (see canonicalUuid), so two spellings of one
    // counterpart meet here instead of on the UNIQUE index mid-transaction.
    if (counterparts.has(row.counterpartId)) {
      throw new RangeError(`counterpartId ${row.counterpartId} appears more than once`);
    }
    counterparts.add(row.counterpartId);
  }
  const ranks = new Set<number>(rows.map((row) => row.rank));
  for (let rank = 0; rank < rows.length; rank++) {
    if (!ranks.has(rank)) {
      throw new RangeError(
        `ranks must be the permutation 0..${rows.length - 1}; ${rank} is missing`,
      );
    }
  }
}

function assertJobsExist(jobIds: string[], organizationByJob: Map<string, string>) {
  for (const jobId of jobIds) {
    if (!organizationByJob.has(jobId)) throw new RangeError(`job ${jobId} does not exist`);
  }
}

/**
 * Replace the source's forward ranking with `rows` — `[]` empties it.
 * Validation happens BEFORE the transaction (one bad row = zero writes);
 * inside it the rows' jobs are resolved to their organization in one IN
 * query (an unknown job = zero writes), the source's previous rows are
 * deleted and the new rows inserted. A database failure mid-way (a foreign
 * key to a person that does not exist, say) rolls the whole replace back and
 * leaves the previous table standing. Idempotent: the same input twice
 * leaves the same row set.
 */
export async function replaceMatchRankings(
  db: AnyDb | Transaction,
  source: MatchRankingSource,
  rows: readonly MatchRankingRowInput[],
): Promise<{ replaced: number }> {
  const sourceId = canonicalUuid("sourceId", source.sourceId);
  const parsed = rows.map((row) => {
    const input = matchRankingRowInputSchema.parse(row);
    return { ...input, counterpartId: canonicalUuid("counterpartId", input.counterpartId) };
  });
  assertRankingSet(parsed);

  return await withTransaction(db, async (tx) => {
    // Every row names exactly one job: the counterpart on a person's table,
    // the source itself on a job's. Resolve the owning organization from the
    // job row, never from the caller.
    const jobIds =
      parsed.length === 0
        ? []
        : source.direction === "person_to_job"
          ? parsed.map((row) => row.counterpartId)
          : [sourceId];
    const organizationByJob = new Map<string, string>();
    if (jobIds.length > 0) {
      const found = await tx
        .select({ id: jobs.id, organizationId: jobs.organizationId })
        .from(jobs)
        .where(inArray(jobs.id, jobIds));
      for (const job of found) organizationByJob.set(job.id, job.organizationId);
      assertJobsExist(jobIds, organizationByJob);
    }

    await tx
      .delete(matchRankings)
      .where(
        and(
          eq(matchRankings.direction, source.direction),
          eq(sourceColumn(source.direction), sourceId),
        ),
      );
    if (parsed.length > 0) {
      await tx.insert(matchRankings).values(
        parsed.map((row) => {
          const isPersonTable = source.direction === "person_to_job";
          const personId = isPersonTable ? sourceId : row.counterpartId;
          const jobId = isPersonTable ? row.counterpartId : sourceId;
          const organizationId = organizationByJob.get(jobId);
          if (organizationId === undefined) throw new RangeError(`job ${jobId} does not exist`);
          return {
            direction: source.direction,
            organizationId,
            personId,
            jobId,
            rank: row.rank,
            forwardScore: row.forwardScore,
            fusedScore: row.fusedScore,
            rankingCount: row.rankingCount,
            retrievers: row.retrievers,
            sections: row.sections,
            profileVersion: row.profileVersion,
            jobVersion: row.jobVersion,
            rankerVersion: row.rankerVersion,
            computedAt: row.computedAt,
          };
        }),
      );
    }
    return { replaced: parsed.length };
  });
}

/** Drop the source's forward ranking — its rows in `direction` only; the other side's rows stay. */
export async function deleteMatchRankingsForSource(
  db: AnyDb | Transaction,
  source: MatchRankingSource,
): Promise<{ deleted: number }> {
  assertUuid("sourceId", source.sourceId);
  const deleted = await db
    .delete(matchRankings)
    .where(
      and(
        eq(matchRankings.direction, source.direction),
        eq(sourceColumn(source.direction), source.sourceId),
      ),
    )
    .returning({ id: matchRankings.id });
  return { deleted: deleted.length };
}

/**
 * Whether ANY forward ranking is stored — the worker's bootstrap predicate
 * (an empty table while chunks exist means the nightly walk has never run
 * here): one indexed probe, never a count.
 */
export async function hasAnyMatchRankings(db: AnyDb | Transaction): Promise<boolean> {
  const rows = await db.select({ id: matchRankings.id }).from(matchRankings).limit(1);
  return rows.length > 0;
}

/** What {@link matchRankingsFreshness} answers — aggregates only, never row data. */
export interface MatchRankingsFreshness {
  /** Stored forward rankings: distinct (direction, source) pairs. */
  tables: number;
  /** The oldest `computed_at` across ALL rows; `null` while the table is empty. */
  oldestComputedAt: Date | null;
}

/**
 * How stale the stored face is — the nightly walk's before-run snapshot: how many forward
 * rankings are stored, and the oldest
 * `computed_at` any row still carries. One aggregate query over the whole
 * table (a nightly single read — no index on `computed_at`, deliberately),
 * returning counts and an instant only: no row data, no PII.
 */
export async function matchRankingsFreshness(
  db: AnyDb | Transaction,
): Promise<MatchRankingsFreshness> {
  const rows = await db
    .select({
      // A source's table is keyed by direction + its source column
      // (the person for person_to_job, the job for job_to_person).
      tables:
        sql<number>`count(DISTINCT (${matchRankings.direction}, CASE WHEN ${matchRankings.direction} = 'person_to_job' THEN ${matchRankings.personId} ELSE ${matchRankings.jobId} END))`.mapWith(
          Number,
        ),
      // Typed through the column's own decoder; `min` over an empty table is
      // NULL, which drizzle passes through undecoded.
      oldestComputedAt: sql`min(${matchRankings.computedAt})`.mapWith(matchRankings.computedAt),
    })
    .from(matchRankings);
  const row = rows[0];
  return {
    tables: row?.tables ?? 0,
    oldestComputedAt: (row?.oldestComputedAt ?? null) as Date | null,
  };
}

/**
 * Whether the source's forward ranking holds at least one row — the
 * degradation probe's predicate (ADR-0072 `precompute_pending`): one indexed
 * `LIMIT 1` read, never the whole table.
 */
export async function hasMatchRankingsForSource(
  db: AnyDb | Transaction,
  source: MatchRankingSource,
): Promise<boolean> {
  assertUuid("sourceId", source.sourceId);
  const rows = await db
    .select({ id: matchRankings.id })
    .from(matchRankings)
    .where(
      and(
        eq(matchRankings.direction, source.direction),
        eq(sourceColumn(source.direction), source.sourceId),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** The source's forward ranking, `rank` ascending. */
export async function readForwardRankings(
  db: AnyDb | Transaction,
  source: MatchRankingSource,
): Promise<MatchRankingRow[]> {
  assertUuid("sourceId", source.sourceId);
  const rows = await db
    .select(selection)
    .from(matchRankings)
    .where(
      and(
        eq(matchRankings.direction, source.direction),
        eq(sourceColumn(source.direction), source.sourceId),
      ),
    )
    .orderBy(asc(matchRankings.rank));
  return rows.map(toRow);
}

/**
 * The source's standing in its COUNTERPARTS' forward rankings: for each of
 * `counterpartIds`, the row (if any) that the counterpart's own table holds
 * for this source — the reverse side of the same pair, read in one IN query.
 * `counterpartIds: []` is `[]` without a query; a malformed id is a
 * RangeError (never silently dropped). Counterparts whose table does not rank
 * the source are simply absent from the result.
 */
export async function readReverseStandings(
  db: AnyDb | Transaction,
  input: MatchRankingSource & { counterpartIds: readonly string[] },
): Promise<MatchRankingRow[]> {
  assertUuid("sourceId", input.sourceId);
  // The same refusal the writer gives a malformed id: a caller that passed the
  // wrong column's values should hear so, not read "not ranked".
  for (const counterpartId of input.counterpartIds) assertUuid("counterpartId", counterpartId);
  if (input.counterpartIds.length === 0) return [];
  const rows = await db
    .select(selection)
    .from(matchRankings)
    .where(
      and(
        eq(matchRankings.direction, reverseOf(input.direction)),
        eq(sourceColumn(input.direction), input.sourceId),
        inArray(counterpartColumn(input.direction), [...input.counterpartIds]),
      ),
    )
    .orderBy(asc(matchRankings.rank));
  return rows.map(toRow);
}
