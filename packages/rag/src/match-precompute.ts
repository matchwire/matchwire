import {
  type AnyDb,
  chunks as chunksTable,
  deleteMatchRankingsForSource,
  jobs,
  type MatchRankingSource,
  persons,
  replaceMatchRankings,
  type Transaction,
  withTransaction,
} from "@matchwire/db";
import {
  MATCH_RANKING_SECTIONS_MAX,
  MATCH_RANKING_SNIPPET_MAX_LENGTH,
  type MatchRankingRowInput,
} from "@matchwire/schema";
import { and, eq, inArray } from "drizzle-orm";
import { type Bm25CapabilityProbe, hasBm25Capability } from "./bm25-capability";
import { EMBEDDING_MODEL } from "./embed";
import {
  latestJobVersions,
  latestProfileVersions,
  MATCH_RANKER_VERSION,
  MATCH_RANKER_VERSION_DENSE,
  MATCH_RRF_K,
  type MatchRetriever,
  type MatchSectionEvidence,
  normalizeMatchScore,
  retrieveOwnerRankings,
} from "./match";
import { type FusedResult, fuseRankings } from "./rrf";
import type { ChunkSource } from "./types";

/**
 * The match PRECOMPUTE engine: for ONE owner (a person or a job) it computes
 * the owner's forward ranking — the owner's stored chunks as queries over the
 * opposite side's chunks, the retrieve (dense + BM25 where the capability
 * exists, dense-only otherwise — ADR-0103) and the RRF fuse — and stores the
 * top {@link MATCH_PRECOMPUTE_DEPTH} counterparts through the `match_rankings`
 * choke (`replaceMatchRankings`, ADR-0072). The serve (`match.ts`) reads
 * these rows and retrieves nothing. Derived material, never a cache of a
 * served result set.
 *
 * What it does NOT do, on purpose:
 *   - write `impressions`: precompute is arithmetic, never exposure — the
 *     exposure-or-fail log belongs to the moment a row is SHOWN, and this
 *     module never imports `recordImpressions`;
 *   - apply live predicates (publication, eligibility, exclusions, the
 *     side-job lens): those are read-time facts, evaluated when the table
 *     is served (`match.ts`). The ONE filter here is "the counterpart exists
 *     as a row" (R2-d), because `match_rankings` carries foreign keys that
 *     `chunks` does not, so a stale chunk for a deleted owner must not make
 *     the whole table unwritable;
 *   - own a ranker id: the id stamped on a row IS the serving engine's base
 *     id (`MATCH_RANKER_VERSION` / `_DENSE`, aliased below), so a stored row
 *     and the impression logged when it is shown name one pipeline by
 *     construction — one fact, never two literals to keep equal.
 */

/** How many counterparts a stored forward ranking holds at most. */
export const MATCH_PRECOMPUTE_DEPTH = 100;

/** The per-(chunk × retriever) pool each retrieve ranks before fusing. */
export const MATCH_PRECOMPUTE_POOL = 100;

/**
 * Fan out as far as the stored ranking reaches. A shallower pass would leave known
 * counterparts stale until the nightly sweep, which also handles counterparts outside the
 * ranking (ADR-0198).
 */
export const MATCH_RECOMPUTE_FANOUT = MATCH_PRECOMPUTE_DEPTH;

/**
 * The ranker id stamped on rows computed with the hybrid (dense + BM25)
 * retrieve — the serving engine's own base id, aliased rather than spelled
 * twice (see the module docblock).
 */
export const MATCH_PRECOMPUTE_RANKER_VERSION = MATCH_RANKER_VERSION;

/** The dense-only sibling of {@link MATCH_PRECOMPUTE_RANKER_VERSION} (ADR-0103). */
export const MATCH_PRECOMPUTE_RANKER_VERSION_DENSE = MATCH_RANKER_VERSION_DENSE;

/** Whose forward ranking: a person ranks jobs, a job ranks persons. */
export interface MatchOwner {
  ownerType: "person" | "job";
  ownerId: string;
}

/** Injectable seams; every default is the production behavior. */
export interface MatchPrecomputeDeps {
  /** The ADR-0103 capability probe (memoized per process by `hasBm25Capability`). */
  probeBm25Capability?: Bm25CapabilityProbe;
  /** The clock `computedAt` is read from — ONCE per computation, so every row agrees. */
  now?: () => Date;
}

/** What {@link recomputeMatchesForOwner} reports: the stored row count and the counterparts, rank order. */
export interface RecomputeMatchesResult {
  rows: number;
  counterpartIds: string[];
}

/** The material {@link buildForwardRankingRows} projects into stored rows. */
export interface ForwardRankingInput {
  ownerType: MatchOwner["ownerType"];
  /** The fused ranking, strongest first (already cut to the depth, or not — the builder cuts). */
  fused: readonly FusedResult[];
  /** How many rankings were fused (the RRF normalization denominator input). */
  rankingCount: number;
  /** The retrieval stages that ran. */
  retrievers: readonly MatchRetriever[];
  /** Counterpart id → its section evidence, strongest first. */
  evidence: ReadonlyMap<string, readonly MatchSectionEvidence[]>;
  /** The counterpart ids that exist as rows of the counterpart table. */
  existing: ReadonlySet<string>;
  /** The owner's own latest version (profile for a person, job for a job); `null` when none. */
  ownerVersion: number | null;
  /** Counterpart id → its latest version (job for a person's table, profile for a job's). */
  counterpartVersions: ReadonlyMap<string, number>;
  computedAt: Date;
}

function isHighSurrogate(last: number) {
  return last >= 0xd800 && last <= 0xdbff;
}

/**
 * Cut a snippet to the stored bound in the SAME unit Zod's `.max` measures
 * (UTF-16 code units). A cut that would split a surrogate pair drops the
 * pair's high half instead — a lone surrogate is not a character. No
 * ellipsis: the stored snippet is material, and display decides how to show a
 * truncated one.
 */
export function truncateSnippet(text: string): string {
  if (text.length <= MATCH_RANKING_SNIPPET_MAX_LENGTH) return text;
  const cut = text.slice(0, MATCH_RANKING_SNIPPET_MAX_LENGTH);
  const last = cut.charCodeAt(cut.length - 1);
  return isHighSurrogate(last) ? cut.slice(0, -1) : cut;
}

/**
 * The pure projection from fused material to stored rows — the unit-test
 * seam. Keeps the fused order, cuts to {@link MATCH_PRECOMPUTE_DEPTH}, drops
 * every counterpart absent from `existing` WITHOUT backfilling (the table may
 * be shorter than the depth), and re-numbers `rank` as the gapless
 * `0..n-1` the writer requires. The ranker id follows the retrieve that ran:
 * hybrid when `bm25` is among the retrievers, dense otherwise.
 *
 * A fused counterpart with no evidence is a broken retrieval (every fused id
 * came from a hit, and every hit leaves evidence), so it throws rather than
 * being dropped or written without sections.
 */
export function buildForwardRankingRows(input: ForwardRankingInput): MatchRankingRowInput[] {
  const rankerVersion = input.retrievers.includes("bm25")
    ? MATCH_PRECOMPUTE_RANKER_VERSION
    : MATCH_PRECOMPUTE_RANKER_VERSION_DENSE;
  const retrievers = [...input.retrievers];
  const kept = input.fused
    .slice(0, MATCH_PRECOMPUTE_DEPTH)
    .filter((entry) => input.existing.has(entry.id));
  return kept.map((entry, rank) => {
    const evidence = input.evidence.get(entry.id);
    if (evidence === undefined || evidence.length === 0) {
      throw new RangeError(`fused counterpart ${entry.id} has no section evidence`);
    }
    const sections = evidence.slice(0, MATCH_RANKING_SECTIONS_MAX).map((section) => ({
      section: section.section,
      weight: section.weight,
      snippet: truncateSnippet(section.snippet),
    }));
    const counterpartVersion = input.counterpartVersions.get(entry.id) ?? null;
    return {
      counterpartId: entry.id,
      rank,
      forwardScore: normalizeMatchScore(entry.score, input.rankingCount),
      fusedScore: entry.score,
      rankingCount: input.rankingCount,
      retrievers,
      sections,
      profileVersion: input.ownerType === "person" ? input.ownerVersion : counterpartVersion,
      jobVersion: input.ownerType === "job" ? input.ownerVersion : counterpartVersion,
      rankerVersion,
      computedAt: input.computedAt,
    };
  });
}

/** The source a table is filed under — the owner, in the writer's vocabulary. */
function sourceOf(owner: MatchOwner): MatchRankingSource {
  return owner.ownerType === "person"
    ? { direction: "person_to_job", sourceId: owner.ownerId }
    : { direction: "job_to_person", sourceId: owner.ownerId };
}

/** Which of `ids` exist as rows of the counterpart table — one IN query. */
async function existingCounterparts(
  tx: Transaction,
  ownerType: MatchOwner["ownerType"],
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows =
    ownerType === "person"
      ? await tx
          .select({ id: jobs.id })
          .from(jobs)
          .where(inArray(jobs.id, [...ids]))
      : await tx
          .select({ id: persons.id })
          .from(persons)
          .where(inArray(persons.id, [...ids]));
  return new Set(rows.map((row) => row.id));
}

/**
 * The computation proper, reporting whether the owner had chunks at all —
 * {@link recomputeMatchesForOwner} tells "no chunks" (drop the table) from
 * "chunks but nothing to rank" (replace it with nothing), the same empty
 * table by two routes.
 */
async function planForwardRanking(
  tx: Transaction,
  owner: MatchOwner,
  deps: MatchPrecomputeDeps,
): Promise<{ hasChunks: boolean; rows: MatchRankingRowInput[] }> {
  // The owner's stored chunks are the query — no document parsing, no
  // embedding calls. Only the rows the running embedder made: an owner whose
  // rows another embedder made has no query in this space, so its table is
  // dropped as "no chunks" until the rebuild reaches it — a mixed-space table
  // would be worse than none.
  const ownerChunks = await tx
    .select({ text: chunksTable.text, embedding: chunksTable.embedding })
    .from(chunksTable)
    .where(
      and(
        eq(chunksTable.ownerType, owner.ownerType),
        eq(chunksTable.ownerId, owner.ownerId),
        eq(chunksTable.embeddingModel, EMBEDDING_MODEL),
      ),
    )
    .orderBy(chunksTable.section, chunksTable.text, chunksTable.id);
  if (ownerChunks.length === 0) return { hasChunks: false, rows: [] };

  // ADR-0103 capability gate, probe-first: a probe error propagates (a
  // database that cannot answer catalog queries is down; never guess a mode).
  const bm25Capable = await hasBm25Capability(tx, deps.probeBm25Capability);
  const counterpartSource: ChunkSource = owner.ownerType === "person" ? "job" : "resume";
  const retrieval = await retrieveOwnerRankings(
    tx,
    ownerChunks,
    counterpartSource,
    MATCH_PRECOMPUTE_POOL,
    bm25Capable,
  );
  const fused = fuseRankings(retrieval.rankings, { k: MATCH_RRF_K }).slice(
    0,
    MATCH_PRECOMPUTE_DEPTH,
  );
  if (fused.length === 0) return { hasChunks: true, rows: [] };

  const candidateIds = fused.map((entry) => entry.id);
  const existing = await existingCounterparts(tx, owner.ownerType, candidateIds);
  const counterpartIds = candidateIds.filter((id) => existing.has(id));

  // Version pins are read at COMPUTE time: a person's table pins the
  // person's profile version on every row and each job's own version; a
  // job's table the mirror. Neither narrows by organization — a precompute
  // has no viewer, and a job id already determines its version.
  const ownerVersions =
    owner.ownerType === "person"
      ? await latestProfileVersions(tx, [owner.ownerId])
      : await latestJobVersions(tx, [owner.ownerId]);
  const counterpartVersions =
    owner.ownerType === "person"
      ? await latestJobVersions(tx, counterpartIds)
      : await latestProfileVersions(tx, counterpartIds);
  const computedAt = (deps.now ?? (() => new Date()))();

  return {
    hasChunks: true,
    rows: buildForwardRankingRows({
      ownerType: owner.ownerType,
      fused,
      rankingCount: retrieval.rankings.length,
      retrievers: retrieval.retrievers,
      evidence: retrieval.evidence,
      existing,
      ownerVersion: ownerVersions.get(owner.ownerId) ?? null,
      counterpartVersions,
      computedAt,
    }),
  };
}

/**
 * Recompute and STORE one owner's forward ranking, one transaction: an owner
 * without chunks has its table dropped; any other owner has its table
 * replaced whole (an empty computation empties it). Returns the stored
 * counterparts in rank order — the fan-out input of the trigger.
 * A job whose row is gone while its chunks linger is the writer's
 * `RangeError` ("job … does not exist"), propagated, never swallowed: a
 * silent success there would hide an unwritable table.
 */
export async function recomputeMatchesForOwner(
  db: AnyDb,
  owner: MatchOwner,
  deps: MatchPrecomputeDeps = {},
): Promise<RecomputeMatchesResult> {
  return await withTransaction(db, async (tx) => {
    const source = sourceOf(owner);
    const plan = await planForwardRanking(tx, owner, deps);
    if (!plan.hasChunks) {
      await deleteMatchRankingsForSource(tx, source);
      return { rows: 0, counterpartIds: [] };
    }
    await replaceMatchRankings(tx, source, plan.rows);
    return { rows: plan.rows.length, counterpartIds: plan.rows.map((row) => row.counterpartId) };
  });
}
