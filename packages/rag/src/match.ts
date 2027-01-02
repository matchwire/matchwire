import { createHash } from "node:crypto";
import {
  type AnyDb,
  CANDIDATE_OR_ENGINE_VIEWER,
  candidateProfileFilterConditions,
  chunks as chunksTable,
  type ImpressionInput,
  type IsOrganizationExcluded,
  jobOrganizationCondition,
  jobRecruitingSql,
  jobVersions,
  jobs,
  type MatchRankingRow,
  type MatchRankingSource,
  matchEligibilitySql,
  sideJobAcceptedSql,
  persons,
  organizations,
  profileVersions,
  readForwardRankings,
  resolveCandidateIdentities,
  readReverseStandings,
  recordImpressions,
  type Transaction,
  withTransaction,
} from "@matchwire/db";
import {
  type CandidateProfile,
  candidateProfileMatchReadiness,
  candidateProfileSchema,
  type DisclosureContext,
  type JobPosting,
  jobPostingSchema,
  MATCH_STAGE_ID_PATTERN,
  type MatchExplanation,
  projectCandidateProfile,
  stripIntentFields,
  matchExplanationToCapture,
  type MatchProposal,
  type MatchReciprocal,
} from "@matchwire/schema";
import { and, eq, inArray, isNotNull, type SQL, sql } from "drizzle-orm";
import { type DenseChunkHit, fetchDenseChunkPoolBatch } from "./dense-retrieval";
import { fairnessRerank, loadFairnessPolicy } from "./fairness";
import { buildPairFeatures, loadLearnedArtifact, scoreLearned } from "./learned";
import type { EmbedTexts } from "./reindex";
import { applyReranker, identityReranker, type Reranker } from "./rerank";
import type { FusedResult } from "./rrf";
import type { ChunkSource } from "./types";

/**
 * The matching engine serves bidirectional, content-based person↔job
 * matching from the PRECOMPUTED forward rankings in `match_rankings`
 * (ADR-0072). It is the REVERSIBLE algorithm layer of research 06 — it reads
 * stored material, owns no state except the impressions it logs through the
 * `recordImpressions` choke point at the moment of return, and issues no
 * retrieval statement while serving: no `<=>`, no `@@@`, no capability
 * probe. The retrieve + fuse that PRODUCE the rows live in
 * `match-precompute.ts` ({@link retrieveOwnerRankings} below is theirs) and
 * run in the worker.
 *
 * Pipeline (each stage a separately exported / injectable step):
 *
 *   read (one transaction: the source document, the source's stored forward
 *     ranking — rank order, at most the precompute depth, and for a person
 *     only the jobs that take new interest now — and, in ONE `IN`
 *     query, the source's standing in each of those counterparts' OWN stored
 *     rankings: the reverse evidence; plus the source's chunk text for the
 *     rerank seam's query — zero embedding calls)
 *   → combine seam ({@link reciprocalCombine} by default — two-sided
 *     harmonic-mean re-scoring of EVERY stored row, the deterministic floor
 *     where the counterpart's table does not rank the source;
 *     {@link passthroughCombine} reproduces the forward-only ordering)
 *   → rerank seam ({@link applyReranker}, default {@link identityReranker};
 *     learned rerank plugs here, fairness last — ADR-0129)
 *   → propose (the LIVE predicates — publication, engine eligibility,
 *     exclusions, the side-job lens — on the counterpart load; canonical
 *     documents, the combined score, a deterministic rationale from the
 *     stored section evidence, version pins as stored at compute time)
 *
 * Every returned proposal is logged as ONE impressions row before the call
 * returns (exposure-or-fail: an unlogged exposure is unrecoverable, so a
 * failed write fails the whole call). Candidates cut by `limit` or the
 * reranker are not logged because an impression exists only for shown
 * results, and the stored rankings are engine material, never exposure.
 */

/**
 * Identifies this ranking pipeline in the impressions log — the base segment
 * of the composed grammar {@link matchRankerVersion} stamps, and the id the
 * precompute writes on every stored row (`match-precompute.ts` aliases it, so
 * a stored row and the impression logged when it is shown name one pipeline
 * by construction). Any ranking-behavior change bumps its segment
 * (ADR-0072); explanation-only changes never do. `:2` is the precomputed
 * serve — stored forward rankings, every row two-sided, no read-time window
 * — against `:1`'s on-demand reverse pass. Stamped when the rows were
 * computed with the hybrid (dense + BM25) retrieve — i.e. the BM25
 * capability was present at compute time (ADR-0103).
 */
export const MATCH_RANKER_VERSION = "match:reciprocal-rrf:2";

/**
 * The dense-only sibling of {@link MATCH_RANKER_VERSION}: stamped when the
 * BM25 capability (pg_search + `chunks_bm25_idx`) was absent and the rows
 * were computed dense-only (ADR-0103). A distinct version, not a degradation
 * notice — vector-only is ADR-0021's sanctioned default quality bar, and per
 * ADR-0072 any ranking-behavior difference must stay distinguishable on the
 * log.
 */
export const MATCH_RANKER_VERSION_DENSE = "match:reciprocal-rrf-dense:2";

/** A retrieval stage that contributed rankings (mirrors the schema enum). */
export type MatchRetriever = "dense" | "bm25";

/**
 * The composed ranker-version grammar — the ONE pure mapping from the
 * retrieve mode plus the active optional stages to the stamped pipeline id,
 * shared by the engine's impression stamping and any surface that displays
 * the id off a proposal's `explanation`. The base segment names the retrieve
 * the stored rows were computed with (ADR-0103; `undefined` — a major-1
 * proposal without an explanation — maps to the hybrid id); each active stage appends its
 * `+learned:<artifactId>` / `+fair:<policyId>` suffix in that locked order.
 * Stage segments are regex-locked ({@link MATCH_STAGE_ID_PATTERN}) so a
 * stamped id can never smuggle grammar separators; a malformed, duplicated,
 * or misordered stage list throws rather than stamping a lying version.
 */
export function matchRankerVersion(
  retrievers?: readonly MatchRetriever[],
  stages: readonly string[] = [],
): string {
  const base =
    retrievers === undefined || retrievers.includes("bm25")
      ? MATCH_RANKER_VERSION
      : MATCH_RANKER_VERSION_DENSE;
  if (stages.length === 0) return base;
  const kinds = stages.map((stage) => {
    const segment = MATCH_STAGE_ID_PATTERN.exec(stage);
    if (segment === null) throw new RangeError(`invalid ranker stage id: ${stage}`);
    return segment[1];
  });
  if (!["learned", "fair", "learned,fair"].includes(kinds.join(","))) {
    throw new RangeError(`invalid ranker stage composition: ${stages.join(", ")}`);
  }
  return `${base}${stages.map((stage) => `+${stage}`).join("")}`;
}

/** RRF dampening constant the engine fuses and normalizes with (ADR-0021 default). */
export const MATCH_RRF_K = 60;

/** Options shared by both match directions. */
interface MatchInputBase {
  /** The viewing person's `subject_token` — required: exposure must be attributable. */
  viewerToken: string;
  /** Where the results are shown, for the impressions log. Default `"match"`. */
  surface?: string;
  /** Max proposals to return. Default 10. */
  limit?: number;
}

export interface MatchJobsForPersonInput extends MatchInputBase {
  personId: string;
  /**
   * Whether a job's organization takes new relationships now, as the caller
   * answers it (ADR-0133). Each owner in the stored ranking is asked once,
   * inside the read's transaction. A set excludes only those jobs of that
   * owner. The excluded jobs leave before `limit` applies, so they never take
   * the place of a job that accepts interest. Absent = nothing is asked.
   */
  isOrganizationExcluded?: IsOrganizationExcluded;
}

export interface MatchPersonsForJobInput extends MatchInputBase {
  jobId: string;
  /** Drop this person from proposals; the viewer never appears as their own match. */
  excludePersonId?: string;
  /**
   * Drop closed org members using the exact
   * `CandidateProfileListFilter.excludeClosedOrgMembers` SQL semantics,
   * pushed into the counterpart load. An excluded finalist drops through the
   * established vanished-between-phases path BEFORE the impressions write, so
   * the logged set stays the returned set; the proposals may under-fill
   * `limit` by the number of excluded finalists (accepted — staff resumes
   * rarely rank, and a shorter honest list beats re-ranking noise).
   */
  excludeClosedOrgMembers?: boolean;
}

/** The impressions writer seam — `recordImpressions` from `@matchwire/db` in production. */
export type RecordImpressionsFn = (
  db: AnyDb,
  context: DisclosureContext | null,
  rows: ImpressionInput[],
) => Promise<unknown>;

/** Injectable seams whose defaults are the production implementations. */
export interface MatchDeps {
  /**
   * RESERVED fallback query-embedding seam. The engine serves from stored
   * rankings and the source owner's stored chunk TEXT, so this is NEVER
   * called — tests inject a fake and assert zero calls.
   */
  embed?: EmbedTexts;
  /**
   * The combine seam. Default {@link reciprocalCombine} (two-sided ranking);
   * inject {@link passthroughCombine} to reproduce forward-only ordering.
   */
  combine?: CombineStage;
  /** The rerank seam (ADR-0022). Default {@link identityReranker}. */
  reranker?: Reranker;
  /** The impressions writer. Default `recordImpressions` (`@matchwire/db`). */
  recordImpressions?: RecordImpressionsFn;
  /** The impression-time clock. Default `() => new Date()`. */
  now?: () => Date;
}

/** Per-section retrieval evidence backing one proposed counterpart. */
export interface MatchSectionEvidence {
  section: string;
  /** The strongest-contributing chunk text in this section. */
  snippet: string;
  /** Summed RRF contribution of this section's hits (higher = stronger). */
  weight: number;
}

/** What the precompute's retrieve stage hands its fuse stage ({@link retrieveOwnerRankings}). */
export interface MatchRetrieval {
  /** One owner-level ranking per (source chunk × retriever) — RRF input. */
  rankings: string[][];
  /** Counterpart owner id → its section evidence, strongest first. */
  evidence: Map<string, MatchSectionEvidence[]>;
  /** The retrieval stages that actually ran (ADR-0103 capability gate). */
  retrievers: MatchRetriever[];
}

/** The two match directions, as the engine and the golden dataset name them. */
export type MatchDirection = "person->jobs" | "job->persons";

/**
 * The deterministic reverse-evidence floor (> 0): used when the counterpart's
 * own stored ranking does not hold the source owner (no reverse evidence).
 * Positive so the harmonic mean stays defined and absent reverse evidence
 * demotes — never zeroes — the pair; below any practically observable real
 * reverse score so absence ranks under evidence. A versioned constant of the
 * ranker (ADR-0072), tunable only with a base-version bump.
 */
export const RECIPROCAL_REVERSE_FLOOR = 0.01;

/** Character cap on the query text handed to the reranker. */
const RERANK_QUERY_MAX_LENGTH = 2000;

/** How many of a row's strongest stored snippets form its rerank candidate text. */
const RERANK_CANDIDATE_SNIPPET_LIMIT = 3;

/**
 * What the engine hands the combine seam alongside the stored forward
 * ranking. `reverse` holds one entry per counterpart whose OWN stored ranking
 * holds the source owner: the source's normalized forward score there — the
 * reverse evidence, read from the table rather than recomputed. Absence
 * means no evidence, and the combine substitutes `floor`; there is no window
 * (the stored ranking is already bounded by the precompute depth, and the
 * reverse side is one `IN` read, so every row is two-sided).
 */
export interface CombineContext {
  direction: MatchDirection;
  /** Counterpart owner id → the source's normalized standing in that counterpart's stored ranking. */
  reverse: ReadonlyMap<string, number>;
  /** The value substituted for a counterpart absent from `reverse` ({@link RECIPROCAL_REVERSE_FLOOR}). */
  floor: number;
}

/**
 * The combine seam: a pure, synchronous re-scoring of the stored forward
 * ranking with the stored reverse evidence (the engine, not the stage,
 * performs I/O). Scores are NORMALIZED `(0, 1]` on both sides of the seam —
 * the stored forward score is already normalized, and the engine treats the
 * stage's output scores as final. Implementations that ignore `ctx`
 * (e.g. {@link passthroughCombine}) stay assignable.
 */
export type CombineStage = (fused: FusedResult[], ctx: CombineContext) => FusedResult[];

/**
 * Identity combine: forward-only ordering, exactly the pre-reciprocal
 * pipeline. Kept exported as the regression twin — injecting it via
 * `MatchDeps.combine` reproduces one-directional ranking on the same
 * fixture.
 */
export const passthroughCombine: CombineStage = (fused) => fused;

/**
 * Harmonic mean of two positive normalized scores — `(0, 1]`, symmetric,
 * monotone in each argument, min-dominated and never above the arithmetic
 * mean: a pair must be wanted from BOTH sides to keep a high combined score
 * (research 06 §1).
 */
export function harmonicMean(a: number, b: number): number {
  if (a <= 0 || b <= 0) {
    throw new RangeError("harmonicMean needs positive inputs");
  }
  return (2 * a * b) / (a + b);
}

/**
 * The default combine: re-scores EVERY row as the harmonic mean of its
 * normalized forward score and its reverse evidence (`ctx.floor` where the
 * counterpart's stored ranking does not hold the source), then sorts by the
 * combined score, descending and stable — equal scores keep the stored
 * (forward) order. No row is left one-sided: there is no window.
 */
export const reciprocalCombine: CombineStage = (fused, ctx) =>
  fused
    .map((entry, index) => ({
      id: entry.id,
      score: harmonicMean(entry.score, ctx.reverse.get(entry.id) ?? ctx.floor),
      index,
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ id, score }) => ({ id, score }));

/**
 * Monotone normalization of a fused RRF score into `(0, 1]`: each fused
 * ranking contributes at most `1 / (k + 1)`, so dividing by the theoretical
 * maximum for `rankingCount` rankings is order-preserving and bounded.
 */
export function normalizeMatchScore(
  fusedScore: number,
  rankingCount: number,
  k: number = MATCH_RRF_K,
): number {
  if (rankingCount <= 0) {
    throw new RangeError("normalizeMatchScore needs at least one fused ranking");
  }
  const maxFusedScore = rankingCount / (k + 1);
  return Math.min(1, fusedScore / maxFusedScore);
}

/**
 * Deterministic rationale template naming the top contributing sections and
 * the single strongest snippet — a pure function of retrieval evidence, no
 * model in the loop.
 */
export function buildMatchRationale(evidence: MatchSectionEvidence[]): string {
  const top = evidence.slice(0, 3);
  const strongest = top[0];
  if (strongest === undefined) return "Content match.";
  const sections = top.map((entry) => entry.section).join(", ");
  const snippet =
    strongest.snippet.length > 120 ? `${strongest.snippet.slice(0, 119)}…` : strongest.snippet;
  return `Content match on ${sections} — strongest evidence: "${snippet}"`;
}

/**
 * Version pins for one proposed pair — PII-free pointers, never content. Read
 * at COMPUTE time and stored on the ranking row (ADR-0072), so the pins name
 * the versions the ranking was computed from.
 */
export interface MatchVersionPins {
  /** The pair's person side: `profile_versions.version` as stored; `null` when none existed. */
  profileVersion: number | null;
  /** The pair's job side: `job_versions.version` as stored; `null` when none existed. */
  jobVersion: number | null;
}

/** Everything {@link buildMatchExplanation} needs — the stored row's material, in memory at propose time. */
export interface BuildMatchExplanationInput {
  /** The retrieval stages the stored ranking was computed with (ADR-0103). */
  retrievers: MatchRetriever[];
  /** This owner's stored section evidence, strongest first. */
  evidence: MatchSectionEvidence[];
  /** The owner's pre-normalization fused RRF score, as stored. */
  fusedScore: number;
  /** Number of fused rankings (the normalization denominator input), as stored. */
  rankingCount: number;
  /** The lowest displayed score in the RETURNED set — the cutoff the counterfactual tests against. */
  minScore: number;
  pins: MatchVersionPins;
  /** The pair's two-sided scoring evidence (format version 2). */
  reciprocal: MatchReciprocal;
  /** Executed optional stage ids — the composed version's suffix segments. */
  stages: string[];
}

/**
 * Build the structured explanation for one returned proposal:
 * a pure projection of the stored retrieval evidence, no model in the loop.
 * The counterfactual is the engine's own arithmetic: the score recomputed
 * without the top section's summed contribution — re-combined with the
 * unchanged reverse value the combine used (evidence or the floor), so it
 * lives in the same domain as the displayed score — compared against the
 * returned set's lowest displayed score. Evidence with <2 sections yields
 * `counterfactual: null` (removing the only evidence is vacuous).
 */
export function buildMatchExplanation(input: BuildMatchExplanationInput): MatchExplanation {
  const top = input.evidence[0];
  const counterfactual =
    input.evidence.length >= 2 && top !== undefined
      ? (() => {
          const forwardWithout = normalizeMatchScore(
            input.fusedScore - top.weight,
            input.rankingCount,
          );
          // Same domain as the displayed score: harmonic-recombined with the
          // reverse value the combine actually used (`reverse` carries it —
          // `windowed` only says whether that value was real evidence or the
          // floor). Section weights can overlap across rankings, so a
          // non-positive remainder degrades to the raw forward arithmetic (the
          // harmonic mean is undefined there).
          const scoreWithout =
            input.reciprocal.reverse !== null && forwardWithout > 0
              ? harmonicMean(forwardWithout, input.reciprocal.reverse)
              : forwardWithout;
          return {
            section: top.section,
            scoreWithout,
            wouldDisplay: scoreWithout >= input.minScore,
          };
        })()
      : null;
  return {
    formatVersion: 2,
    retrievers: input.retrievers,
    rankingCount: input.rankingCount,
    fusedScore: input.fusedScore,
    sections: input.evidence.map(({ section, snippet, weight }) => ({
      section,
      snippet,
      weight,
    })),
    profileVersion: input.pins.profileVersion,
    jobVersion: input.pins.jobVersion,
    counterfactual,
    reciprocal: input.reciprocal,
    stages: input.stages,
  };
}

/** Latest `profile_versions.version` per person, one grouped query (empty ids → empty map). */
export async function latestProfileVersions(
  tx: Transaction,
  personIds: string[],
): Promise<Map<string, number>> {
  if (personIds.length === 0) return new Map();
  const rows = await tx
    .select({
      id: profileVersions.personId,
      version: sql<number>`max(${profileVersions.version})`,
    })
    .from(profileVersions)
    .where(inArray(profileVersions.personId, personIds))
    .groupBy(profileVersions.personId);
  return new Map(rows.map((row) => [row.id, row.version]));
}

/** Latest `job_versions.version` per job, one grouped query (empty ids → empty map). */
export async function latestJobVersions(
  tx: Transaction,
  jobIds: string[],
): Promise<Map<string, number>> {
  if (jobIds.length === 0) return new Map();
  const rows = await tx
    .select({
      id: jobVersions.jobId,
      version: sql<number>`max(${jobVersions.version})`,
    })
    .from(jobVersions)
    .where(inArray(jobVersions.jobId, jobIds))
    .groupBy(jobVersions.jobId);
  return new Map(rows.map((row) => [row.id, row.version]));
}

/** What a BM25 pool hands {@link retrieveOwnerRankings}'s absorb — the owner/section/snippet triple. */
export interface Bm25ChunkPoolHit {
  ownerId: string;
  section: string;
  text: string;
}

/**
 * The retrieve stage's injectable pool fetchers. Production leaves them at
 * their defaults (the one-statement LATERAL batches); the retrieval identity
 * test swaps in the per-chunk fetchers to prove the batch changes nothing.
 */
export interface MatchRetrieveDeps {
  /** One dense pool per source chunk embedding, input order, all over `source`. */
  fetchDensePools?: (
    tx: Transaction,
    embeddings: number[][],
    source: ChunkSource,
    limit: number,
  ) => Promise<DenseChunkHit[][]>;
  /** One BM25 pool per query term, input order, all over `source`. */
  fetchBm25Pools?: (
    tx: Transaction,
    terms: string[],
    source: ChunkSource,
    limit: number,
  ) => Promise<Bm25ChunkPoolHit[][]>;
}

const defaultFetchDensePools: NonNullable<MatchRetrieveDeps["fetchDensePools"]> = (
  tx,
  embeddings,
  source,
  limit,
) => fetchDenseChunkPoolBatch(tx, { embeddings, source, limit });

/**
 * The PRECOMPUTE's retrieve stage (`match-precompute.ts` — the serve never
 * calls it): for EACH of the source owner's stored chunks, rank the
 * marketplace's opposite-`source` chunks densely (pgvector cosine against the
 * chunk's stored embedding — zero embedding calls) and — when `bm25Capable`
 * (ADR-0103) — lexically (BM25 on the chunk's text), then collapse each
 * chunk-level ranking to first-seen owner order. Without the capability no
 * `@@@` statement is ever sent. The returned rankings feed the precompute's
 * RRF fuse; the evidence is stored per row and backs the served explanations.
 *
 * Both legs fetch every chunk's pool in ONE statement before the loop (the
 * LATERAL batches in `dense-retrieval.ts` and {@link bm25ChunkPoolBatchQuery})
 * — one owner costs 1 dense statement plus at most 1 BM25 statement, not one
 * per chunk — and the loop absorbs pool by pool in per-chunk dense → BM25
 * order, because `fuseRankings` resolves ties first-seen and that order is
 * part of the ranking.
 */
export async function retrieveOwnerRankings(
  tx: Transaction,
  sourceChunks: ReadonlyArray<{ text: string; embedding: number[] }>,
  counterpartSource: ChunkSource,
  poolSize: number,
  bm25Capable: boolean,
  deps: MatchRetrieveDeps = {},
): Promise<MatchRetrieval> {
  const rankings: string[][] = [];
  const accumulator = new Map<
    string,
    Map<string, { weight: number; snippetWeight: number; snippet: string }>
  >();

  const absorb = (hits: ReadonlyArray<{ ownerId: string; section: string; text: string }>) => {
    const ownersInOrder: string[] = [];
    const seen = new Set<string>();
    hits.forEach((hit, index) => {
      if (!seen.has(hit.ownerId)) {
        seen.add(hit.ownerId);
        ownersInOrder.push(hit.ownerId);
      }
      const weight = 1 / (MATCH_RRF_K + index + 1);
      let sections = accumulator.get(hit.ownerId);
      if (sections === undefined) {
        sections = new Map();
        accumulator.set(hit.ownerId, sections);
      }
      const entry = sections.get(hit.section) ?? { weight: 0, snippetWeight: 0, snippet: "" };
      entry.weight += weight;
      if (weight > entry.snippetWeight) {
        entry.snippetWeight = weight;
        entry.snippet = hit.text;
      }
      sections.set(hit.section, entry);
    });
    if (ownersInOrder.length > 0) rankings.push(ownersInOrder);
  };

  const fetchDensePools = deps.fetchDensePools ?? defaultFetchDensePools;
  const fetchBm25Pools = deps.fetchBm25Pools ?? fetchBm25ChunkPoolBatch;

  // The shared HNSW-eligible fetch uses raw distance ASC in SQL, then a
  // deterministic (similarity desc, chunk id tiebreak) re-sort in memory —
  // once for every chunk, in one statement.
  const densePools = await fetchDensePools(
    tx,
    sourceChunks.map((chunk) => chunk.embedding),
    counterpartSource,
    poolSize,
  );
  if (densePools.length !== sourceChunks.length) {
    throw new RangeError(
      `retrieve: ${densePools.length} dense pools for ${sourceChunks.length} source chunks`,
    );
  }

  // The BM25 leg skips a chunk whose text leaves no query term; the terms'
  // positions map back onto chunk indexes so each pool lands on its chunk.
  const bm25Terms: string[] = [];
  const bm25ChunkIndexes: number[] = [];
  if (bm25Capable) {
    sourceChunks.forEach((chunk, index) => {
      const query = bm25QueryFrom(chunk.text);
      if (query === "") return;
      bm25Terms.push(query);
      bm25ChunkIndexes.push(index);
    });
  }
  const bm25Pools = new Map<number, Bm25ChunkPoolHit[]>();
  if (bm25Terms.length > 0) {
    const pools = await fetchBm25Pools(tx, bm25Terms, counterpartSource, poolSize);
    if (pools.length !== bm25Terms.length) {
      throw new RangeError(`retrieve: ${pools.length} BM25 pools for ${bm25Terms.length} terms`);
    }
    pools.forEach((pool, position) => {
      bm25Pools.set(bm25ChunkIndexes[position] as number, pool);
    });
  }

  sourceChunks.forEach((_chunk, index) => {
    absorb(densePools[index] as DenseChunkHit[]);
    const bm25Pool = bm25Pools.get(index);
    if (bm25Pool !== undefined) absorb(bm25Pool);
  });

  const evidence = new Map<string, MatchSectionEvidence[]>();
  for (const [ownerId, sections] of accumulator) {
    evidence.set(
      ownerId,
      [...sections.entries()]
        .map(([section, entry]) => ({ section, snippet: entry.snippet, weight: entry.weight }))
        .sort((a, b) => b.weight - a.weight || a.section.localeCompare(b.section)),
    );
  }
  return { rankings, evidence, retrievers: bm25Capable ? ["dense", "bm25"] : ["dense"] };
}

/**
 * The BM25 chunk-pool query is {@link denseChunkPoolQuery}'s lexical sibling.
 * It is exported for the integration tests and the tokenizer comparison; the
 * engine issues {@link bm25ChunkPoolBatchQuery}, which runs this shape once per
 * term. The `source` equality predicate is served INSIDE the BM25 index scan (a
 * Tantivy `term` query, no heap post-filter) because `chunks_bm25_idx` indexes
 * the column — `packages/db/paradedb/0001_bm25_index.sql`.
 */
export function bm25ChunkPoolQuery(source: ChunkSource, query: string, limit: number): SQL {
  return sql`
      SELECT owner_id, section, text, paradedb.score(id) AS score
      FROM chunks
      WHERE source = ${source} AND text @@@ ${query}
      ORDER BY score DESC, id
      LIMIT ${limit}
    `;
}

/**
 * The many-term sibling of {@link bm25ChunkPoolQuery}, and the statement the
 * precompute's BM25 leg issues: every term's pool in ONE statement, the terms
 * unnested WITH ORDINALITY from a single `text[]` parameter and a LATERAL
 * subquery per term running EXACTLY the single-term shape. Measured on
 * pg_search 0.24.1 (`EXPLAIN (VERBOSE, COSTS OFF)`, pinned in the BM25
 * pushdown suite): the inner path stays the ParadeDB custom scan over
 * `chunks_bm25_idx` with the top-N executor, `source` an indexed `term`
 * filter, the per-row term a parsed outer reference — no heap re-check.
 */
export function bm25ChunkPoolBatchQuery(source: ChunkSource, terms: string[], limit: number): SQL {
  return sql`
      SELECT q.idx, c.id, c.owner_id, c.section, c.text, c.score
      FROM unnest(${sql.param(terms)}::text[]) WITH ORDINALITY AS q(term, idx)
      CROSS JOIN LATERAL (
        SELECT id, owner_id, section, text, paradedb.score(id) AS score
        FROM chunks
        WHERE source = ${source} AND text @@@ q.term
        ORDER BY score DESC, id
        LIMIT ${limit}
      ) c
    `;
}

/**
 * One BM25 pool per term in one statement — EXACTLY `terms.length` pools,
 * input order, a term without hits owning an empty pool. Each pool is put in
 * the single-term order (score DESC, id ASC) in memory, so the contract does
 * not ride on the join's row order.
 */
async function fetchBm25ChunkPoolBatch(
  tx: Transaction,
  terms: string[],
  source: ChunkSource,
  limit: number,
): Promise<Bm25ChunkPoolHit[][]> {
  if (terms.length === 0) return [];
  const result = await tx.execute(bm25ChunkPoolBatchQuery(source, terms, limit));
  const pools = Array.from(
    { length: terms.length },
    (): Array<Bm25ChunkPoolHit & { id: string; score: number }> => [],
  );
  for (const row of result.rows as Array<{
    idx: string | number;
    id: string;
    owner_id: string;
    section: string;
    text: string;
    score: number;
  }>) {
    const poolIndex = Number(row.idx) - 1;
    const pool = pools[poolIndex];
    if (pool === undefined) {
      throw new RangeError(
        `bm25 retrieval: ordinality ${String(row.idx)} outside ${terms.length} terms`,
      );
    }
    pool.push({
      id: String(row.id),
      ownerId: String(row.owner_id),
      section: String(row.section),
      text: String(row.text),
      score: Number(row.score),
    });
  }
  return pools.map((pool) =>
    [...pool]
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(({ ownerId, section, text }) => ({ ownerId, section, text })),
  );
}

/**
 * BM25 query from raw chunk text: keep letters/digits only and lowercase, so
 * free resume / posting text can neither break the ParadeDB query parser nor
 * smuggle in query-syntax keywords (an all-caps "DUTIES AND RESPONSIBILITIES"
 * must stay terms, not a boolean). The BM25 tokenizer lowercases anyway, so
 * ranking is unchanged. Deterministic. Exported so the tokenizer comparison
 * searches for the exact terms the engine searches for, never a drifting copy.
 */
export function bm25QueryFrom(text: string): string {
  return text
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .toLowerCase();
}

/**
 * The marketplace's best counterpart JOBS for one person, as ranked
 * `MatchProposal[]` (descending score, `limit` default 10), served from the
 * person's STORED forward ranking (`match_rankings`, ADR-0072). "The
 * marketplace" is the whole install (ADR-0070): proposals span EVERY
 * employer's published postings, because a candidate belongs to no
 * organization — the organization axis lives in the viewer seam's staff arm,
 * which this face does not have. A missing / erased person, or one whose
 * ranking is not computed yet (`matchDegradation` says which),
 * returns `[]` without throwing and logs nothing. A job that is unpublished,
 * not recruiting or excluded by `isOrganizationExcluded` leaves the stored
 * ranking before `limit` applies. The counterpart load checks publication and
 * recruitment again before impressions. The engine eligibility rule (ADR-0136)
 * rides the same load: while the person holds an ACTIVE candidacy with an
 * organization, that organization's other jobs are never proposed.
 * Active learned / fairness stages break descending-score order (displayed scores stay combined).
 *
 * This direction is the person's own read: only the person's own credential
 * asks it (ADR-0200), next to the engine and its measurement harnesses, so
 * every proposal's `candidate` seat is the person's raw canonical document.
 * `context` is the caller's disclosure discriminant, seated as
 * {@link matchPersonsForJob}'s second argument is, and its type is `null`
 * alone. The argument stays because ADR-0067 rule 1 has every reader of
 * person or job data take its disclosure scope as a required argument: the
 * caller writes the `null` itself, so a read that leaves its scope unsaid
 * cannot be written. An organization context throws before any ranking read
 * or exposure write. Nothing here projects the person's document for an
 * employer, so answering would hand the raw document to that employer. The
 * type refuses an organization at compile time. The throw catches a caller
 * that gets past the type, such as one built against an older signature or
 * one that casts.
 */
export async function matchJobsForPerson(
  db: AnyDb,
  context: null,
  input: MatchJobsForPersonInput,
  deps: MatchDeps = {},
): Promise<MatchProposal[]> {
  if (context !== null) {
    throw new TypeError(
      "matchJobsForPerson is the person's own read and takes no organization context (ADR-0200)",
    );
  }
  return await matchCounterparts<CandidateProfile, JobPosting>(
    db,
    // No reader organization on this direction's exposure attribution: the
    // proposals span every employer (ADR-0070) and each logged exposure is
    // attributed to the job it showed, not to whoever was looking.
    null,
    {
      ...resolveInput(input),
      direction: "person->jobs",
      ownerType: "person",
      ownerId: input.personId,
      rankingSource: { direction: "person_to_job", sourceId: input.personId },
      itemKind: "job",
      loadSourceDoc: async (tx) => {
        const [row] = await tx
          .select({ resume: persons.resume })
          .from(persons)
          .where(eq(persons.id, input.personId))
          .limit(1);
        if (row === undefined) return undefined;
        const profile = candidateProfileSchema.parse(row.resume);
        // Skip retrieval when the profile lacks both work and education. The SQL
        // eligibility check would exclude it anyway.
        if (!candidateProfileMatchReadiness(profile).ready) return undefined;
        // A candidate must specify where they can work before matching in either
        // direction. Stop here to avoid an unnecessary retrieval.
        if ((profile.desiredLocations?.length ?? 0) === 0) return undefined;
        return profile;
      },
      admitCounterparts: async (tx, jobIds) => {
        const rows = await tx
          .select({ id: jobs.id, organizationId: jobs.organizationId })
          .from(jobs)
          .where(and(inArray(jobs.id, jobIds), isNotNull(jobs.publishedAt), jobRecruitingSql()));
        const { isOrganizationExcluded } = input;
        if (isOrganizationExcluded === undefined) return new Set(rows.map((row) => row.id));
        const exclusions = new Map<string, boolean | ReadonlySet<string>>();
        for (const organizationId of new Set(rows.map((row) => row.organizationId))) {
          exclusions.set(organizationId, await isOrganizationExcluded(organizationId, tx));
        }
        return new Set(
          rows
            .filter(({ id, organizationId }) => {
              const excluded = exclusions.get(organizationId);
              return !excluded || (excluded !== true && !excluded.has(id));
            })
            .map((row) => row.id),
        );
      },
      loadCounterparts: async (tx, ownerIds) => {
        const rows = await tx
          .select({ id: jobs.id, posting: jobs.posting, organizationName: organizations.name })
          .from(jobs)
          .innerJoin(organizations, eq(organizations.id, jobs.organizationId))
          .where(
            and(
              inArray(jobs.id, ownerIds),
              // The organization axis, through the ADR-0149 viewer seam: this
              // is the candidate's own lens over ONE shared marketplace
              // (ADR-0070), so the seam's candidate arm narrows by nothing.
              // Composed rather than omitted so the ABSENCE reads as the
              // viewer's discriminant — restoring a narrowing here means
              // claiming this serve is a staff face, which it is not.
              jobOrganizationCondition(CANDIDATE_OR_ENGINE_VIEWER, null),
              // Published only, checked again: a job can be unpublished after
              // `admitCounterparts` read it. Drop it here, before the returned
              // set is logged (logged = shown). A dropped job is skipped like
              // an erased counterpart, so the result may fall below `limit`.
              isNotNull(jobs.publishedAt),
              // Engine eligibility (ADR-0136/0137, default-on, no caller
              // opt-out): the active-candidacy and candidate-refusal gates
              // drop pairs here — same vanished-between-phases path, before
              // the impressions write. Employer declines never gate this
              // direction (ADR-0137's asymmetry, decided by the seam).
              matchEligibilitySql({
                organizationId: sql`${jobs.organizationId}`,
                personId: sql`${input.personId}`,
                servedJobId: sql`${jobs.id}`,
                direction: "person->jobs",
              }),
              // The delivery arm (ADR-0165): a side-job-only participant —
              // job-change axis not outward AND side-job desire open — is
              // served only postings that can be worked as a side job, so
              // their lens holds exactly the takeable jobs. Everyone else
              // keeps the full lens: the narrowing keys on the person's own
              // positive declaration, never on the absence of one (an
              // undeclared-intent person losing their lens would be a
              // regression). The drop is silent (the refusal gate's
              // posture): no exclusion reason names it on the employer side.
              sql`((SELECT (${persons.resume} ->> 'openToWork')::boolean IS TRUE OR (${persons.resume} ->> 'sideJobDesire') IS DISTINCT FROM 'open' FROM ${persons} WHERE ${persons.id} = ${input.personId}) OR ${sideJobAcceptedSql()})`,
            ),
          );
        return new Map(
          rows.map((row) => {
            const doc = jobPostingSchema.parse(row.posting);
            doc.hiringOrganization.name = row.organizationName;
            return [row.id, { itemRef: row.id, doc }] as const;
          }),
        );
      },
      buildProposal: (candidate, job, score, rationale) => ({ candidate, job, score, rationale }),
    },
    deps,
  );
}

/**
 * The marketplace's best counterpart PERSONS for one job — the mirror of
 * {@link matchJobsForPerson} on the same corpus, roles swapped. Shown persons
 * are logged by `subject_token`, never `persons.id`, keeping the capture layer
 * PII-free (ADR-0064). The engine eligibility rule (ADR-0136) rides the
 * counterpart load: a person with an ACTIVE candidacy on another of this
 * organization's jobs is never proposed for this one, and a person whose
 * intentions leave them outside matching (ADR-0165) is proposed for none.
 * Active learned / fairness stages break descending-score order (displayed scores stay combined).
 */
export async function matchPersonsForJob(
  db: AnyDb,
  context: DisclosureContext,
  input: MatchPersonsForJobInput,
  deps: MatchDeps = {},
): Promise<MatchProposal[]> {
  // Use the shared filter-to-SQL translation from the list choke points,
  // composed into the counterpart load below. Built (and uuid-validated)
  // BEFORE any read — a refused excludePersonId never touches the DB.
  const exclusionConditions = candidateProfileFilterConditions({
    ...(input.excludePersonId !== undefined && { excludePersonId: input.excludePersonId }),
    ...(input.excludeClosedOrgMembers !== undefined && {
      excludeClosedOrgMembers: input.excludeClosedOrgMembers,
    }),
  });
  const proposals = await matchCounterparts<JobPosting, CandidateProfile>(
    db,
    context,
    {
      ...resolveInput(input),
      direction: "job->persons",
      ownerType: "job",
      ownerId: input.jobId,
      rankingSource: { direction: "job_to_person", sourceId: input.jobId },
      itemKind: "person",
      exposureContext: { jobId: input.jobId },
      loadSourceDoc: async (tx) => {
        const [row] = await tx
          .select({ posting: jobs.posting })
          .from(jobs)
          .where(and(eq(jobs.id, input.jobId), eq(jobs.organizationId, context.organizationId)))
          .limit(1);
        return row === undefined ? undefined : jobPostingSchema.parse(row.posting);
      },
      loadCounterparts: async (tx, ownerIds) => {
        // The exclusion predicates ride the counterpart load, so an
        // excluded person is indistinguishable from one erased between
        // phases, and both drop before the impressions write. The engine
        // eligibility predicate (ADR-0136) composes here too — default-on,
        // no caller opt-out: a person with an ACTIVE candidacy elsewhere in
        // this organization never surfaces for another of its jobs, and a
        // person outside matching by their intentions (ADR-0165) never
        // surfaces for any.
        const rows = await tx
          .select({ id: persons.id, subjectToken: persons.subjectToken, resume: persons.resume })
          .from(persons)
          .where(
            and(
              inArray(persons.id, ownerIds),
              ...exclusionConditions,
              matchEligibilitySql({
                organizationId: sql`${context.organizationId}`,
                personId: sql`${persons.id}`,
                servedJobId: sql`${input.jobId}`,
                direction: "job->persons",
              }),
            ),
          );
        return new Map(
          rows.map((row) => [
            row.id,
            { itemRef: row.subjectToken, doc: candidateProfileSchema.parse(row.resume) },
          ]),
        );
      },
      buildProposal: (job, candidate, score, rationale) => ({ candidate, job, score, rationale }),
    },
    deps,
  );
  return await foldMatchProposalsForOrganization(db, context, proposals);
}

/**
 * The rationale an anonymous-stage proposal carries in place of the engine's
 * evidence line (ADR-0200/ADR-0067 rule 4): the real rationale and the
 * explanation quote the person's own document — full-granularity free text —
 * so below an active full grant they are withheld whole, never degraded.
 */
export const ANONYMOUS_MATCH_RATIONALE =
  "anonymous-stage proposal: content evidence is withheld until the person's " +
  "application or explicit consent opens full disclosure";

/**
 * The consent fold over the employer direction's proposals (ADR-0200): a
 * proposal carries the canonical profile — intent-stripped, since intent never
 * rides an employer-served document on either arm (ADR-0117) — and the
 * engine's document-quoting rationale/explanation only under the viewing
 * organization's active full grant; every other proposal carries the
 * basics-omitted, intent-stripped anonymous projection with the fixed
 * {@link ANONYMOUS_MATCH_RATIONALE}. Runs AFTER the exposure write: the
 * impression capture is PII-free by construction and logs the ranking fact,
 * not the projection.
 */
async function foldMatchProposalsForOrganization(
  db: AnyDb,
  context: DisclosureContext,
  proposals: MatchProposal[],
): Promise<MatchProposal[]> {
  const identities = await resolveCandidateIdentities(
    db,
    context,
    proposals.flatMap((proposal) => (proposal.itemRef === undefined ? [] : [proposal.itemRef])),
  );
  return proposals.map((proposal) => {
    const level =
      proposal.itemRef === undefined ? undefined : identities.get(proposal.itemRef)?.level;
    if (level === "full") {
      return {
        ...proposal,
        candidate: stripIntentFields(proposal.candidate as CandidateProfile),
      };
    }
    const { explanation: _explanation, ...rest } = proposal;
    return {
      ...rest,
      // Built by THIS direction's loadCounterparts as the full document.
      candidate: stripIntentFields(
        projectCandidateProfile(proposal.candidate as CandidateProfile, "anonymous"),
      ),
      rationale: ANONYMOUS_MATCH_RATIONALE,
    };
  });
}

function resolveInput(input: MatchInputBase): {
  viewerToken: string;
  surface: string;
  limit: number;
} {
  return {
    viewerToken: input.viewerToken,
    surface: input.surface ?? "match",
    limit: input.limit ?? 10,
  };
}

interface DirectionSpec<SDoc, CDoc> {
  direction: MatchDirection;
  ownerType: "person" | "job";
  ownerId: string;
  /** The stored ranking this direction serves from — the owner, in the storage layer's vocabulary. */
  rankingSource: MatchRankingSource;
  itemKind: "person" | "job";
  viewerToken: string;
  surface: string;
  limit: number;
  /**
   * Keep the served job ID in the impression context. The fit report needs both IDs and
   * `item_ref` identifies only the person.
   */
  exposureContext?: Record<string, unknown>;
  /** Load + parse the source owner's canonical document; `undefined` = invisible. */
  loadSourceDoc(tx: Transaction): Promise<SDoc | undefined>;
  /**
   * The stored counterparts that may take a place within `limit`. Absent = all
   * of them. `loadCounterparts` still decides what is shown, because a
   * counterpart can change after this read.
   */
  admitCounterparts?(tx: Transaction, ownerIds: string[]): Promise<ReadonlySet<string>>;
  /** Load + parse the counterpart rows for the final owner ids — the LIVE predicates ride here. */
  loadCounterparts(
    tx: Transaction,
    ownerIds: string[],
  ): Promise<Map<string, { itemRef: string; doc: CDoc }>>;
  buildProposal(source: SDoc, counterpart: CDoc, score: number, rationale: string): MatchProposal;
}

async function matchCounterparts<SDoc, CDoc>(
  db: AnyDb,
  context: DisclosureContext | null,
  spec: DirectionSpec<SDoc, CDoc>,
  deps: MatchDeps,
): Promise<MatchProposal[]> {
  const combine = deps.combine ?? reciprocalCombine;
  const reranker = deps.reranker ?? identityReranker;
  const record = deps.recordImpressions ?? recordImpressions;
  // Read the same way off a REVERSE row, whose other side is that counterpart.
  const counterpartId = (row: MatchRankingRow) =>
    spec.rankingSource.direction === "person_to_job" ? row.jobId : row.personId;

  // Read (one withTransaction transaction, one snapshot): the source owner's
  // document, its stored forward ranking, the reverse evidence in ONE `IN`
  // query, and the source's chunk TEXT as the rerank seam's query — no
  // document parsing, no embedding calls, no retrieval statement, no probe.
  const plan = await withTransaction(db, async (tx) => {
    const sourceDoc = await spec.loadSourceDoc(tx);
    if (sourceDoc === undefined) return undefined;
    const stored = await readForwardRankings(tx, spec.rankingSource);
    if (stored.length === 0) return undefined;
    const admitted = await spec.admitCounterparts?.(tx, stored.map(counterpartId));
    const rows =
      admitted === undefined ? stored : stored.filter((row) => admitted.has(counterpartId(row)));
    if (rows.length === 0) return undefined;
    const sourceChunks = await tx
      .select({ text: chunksTable.text })
      .from(chunksTable)
      .where(and(eq(chunksTable.ownerType, spec.ownerType), eq(chunksTable.ownerId, spec.ownerId)))
      .orderBy(chunksTable.section, chunksTable.text, chunksTable.id);
    // The reverse side of every pair, read rather than recomputed: each
    // counterpart's own stored ranking, the row (if any) it holds for THIS
    // source — its `forwardScore` there is the source's reverse standing.
    const standings = await readReverseStandings(tx, {
      ...spec.rankingSource,
      counterpartIds: rows.map(counterpartId),
    });
    const reverse = new Map(standings.map((row) => [counterpartId(row), row.forwardScore]));
    return { sourceDoc, sourceChunks, rows, reverse };
  });
  // A missing or erased owner, one whose ranking is not computed yet and one
  // whose stored counterparts were all left out return `[]` and log nothing.
  // An erased person must leave no new trace.
  if (plan === undefined) return [];

  const { rows } = plan;
  const firstRow = rows[0];
  if (firstRow === undefined) return [];
  const rowByOwner = new Map(rows.map((row) => [counterpartId(row), row]));
  // Every id downstream came from a stored row: the combine seam re-scores
  // the ids it was handed and the rerank seam returns only ids it was handed
  // — so a miss here is a broken (injected) seam, said out loud rather than
  // papered over with a zero.
  const rowOf = (ownerId: string): MatchRankingRow => {
    const row = rowByOwner.get(ownerId);
    if (row === undefined) throw new RangeError(`reranked id ${ownerId} is not a stored row`);
    return row;
  };

  // Combine seam (pure): stored normalized forward scores in, final scores
  // out — the harmonic re-scoring of every row under the default
  // `reciprocalCombine`, the untouched forward ranking under
  // `passthroughCombine`.
  const combined = combine(
    rows.map((row) => ({ id: counterpartId(row), score: row.forwardScore })),
    { direction: spec.direction, reverse: plan.reverse, floor: RECIPROCAL_REVERSE_FLOOR },
  );
  if (combined.length === 0) return [];
  const scoreByOwner = new Map(combined.map((entry) => [entry.id, entry.score]));

  // Rerank seam (outside any transaction — a real reranker is a model call):
  // the source's chunk text is the query, each row's strongest stored
  // snippets its candidate text.
  const query = plan.sourceChunks
    .map((chunk) => chunk.text)
    .join("\n")
    .slice(0, RERANK_QUERY_MAX_LENGTH);
  const candidates = combined.map((entry) => ({
    id: entry.id,
    text: rowOf(entry.id)
      .sections.slice(0, RERANK_CANDIDATE_SNIPPET_LIMIT)
      .map((section) => section.snippet)
      .join("\n"),
  }));
  let finalOwners = await applyReranker(reranker, query, candidates, spec.limit);
  if (finalOwners.length === 0) return [];

  // Optional rerank-phase stages, in the locked order (ADR-0129): the
  // ADR-0022 reranker above → learned re-score → fairness re-rank last.
  // Each active stage appends its version-grammar segment, so the stamped
  // id and the explanation's stage list stay one fact.
  const stages: string[] = [];

  // Learned stage — off unless the artifact env is set; a configured but
  // malformed artifact throws HERE, before any load or log (never a silent
  // fallback). A pure, deterministic reorder over feature registry v1
  // (stable ties) from the STORED quantities; the displayed score stays the
  // combined score.
  const artifact = loadLearnedArtifact();
  if (artifact !== null) {
    const features = buildPairFeatures(
      finalOwners.map((owner) => {
        const row = rowOf(owner.id);
        return {
          id: owner.id,
          forward: row.forwardScore,
          // The value the combine used — evidence or the floor, never null
          // (scored ≡ featured ≡ explained).
          reverse: plan.reverse.get(owner.id) ?? RECIPROCAL_REVERSE_FLOOR,
          combined: scoreByOwner.get(owner.id) ?? 0,
          rankingCount: row.rankingCount,
          retrieverCount: row.retrievers.length,
          topSectionWeight: row.sections[0]?.weight ?? 0,
        };
      }),
    );
    finalOwners = finalOwners
      .map((owner, index) => {
        const vector = features.get(owner.id);
        return {
          owner,
          index,
          value: vector === undefined ? 0 : scoreLearned(vector, artifact),
        };
      })
      .sort((a, b) => b.value - a.value || a.index - b.index)
      .map((entry) => entry.owner);
    stages.push(`learned:${artifact.artifactId}`);
  }

  // Propose: counterpart canonical documents, Zod-parsed at read (ADR-0065),
  // through the direction's LIVE predicates — publication, engine
  // eligibility, exclusions, the side-job lens — in one transaction. The
  // version pins come off the stored row (pinned at compute time), not from
  // a second read.
  const finalIds = finalOwners.map((owner) => owner.id);
  const counterparts = await withTransaction(db, (tx) => spec.loadCounterparts(tx, finalIds));
  let kept: Array<{
    ownerId: string;
    itemRef: string;
    doc: CDoc;
    score: number;
    row: MatchRankingRow;
  }> = [];
  for (const owner of finalOwners) {
    const counterpart = counterparts.get(owner.id);
    const score = scoreByOwner.get(owner.id);
    // Erased, unpublished or no longer recruiting since the ranking was read,
    // or excluded by a rule of the final load: dropped here, BEFORE the
    // impressions write, so the result may under-fill `limit` (nothing is
    // promoted to fill it).
    if (counterpart === undefined || score === undefined) continue;
    kept.push({
      ownerId: owner.id,
      itemRef: counterpart.itemRef,
      doc: counterpart.doc,
      score,
      row: rowOf(owner.id),
    });
  }
  if (kept.length === 0) return [];

  // Fairness stage — LAST, so its exposure guarantees survive every other
  // reorder (ADR-0107). It runs on the RETURNED set, keyed by `itemRef`
  // (the operator-visible identity the impressions log and the audit share),
  // consumes only the injected bucket mapping and aggregate targets, and
  // never rescores: proposal scores and capture stay label-free — the
  // policy's only observable trace is the version suffix.
  const policy = loadFairnessPolicy();
  if (policy !== null) {
    kept = fairnessRerank(
      kept.map((entry) => ({ ...entry, id: entry.itemRef })),
      new Map(Object.entries(policy.buckets)),
      new Map(Object.entries(policy.targets)),
      policy.k,
    ).map(({ id: _id, ...entry }) => entry);
    stages.push(`fair:${policy.policyId}`);
  }

  // The RETURNED set's lowest displayed score — the cutoff the counterfactual
  // tests against (known only once the set is final, hence the second pass).
  const minScore = Math.min(...kept.map((entry) => entry.score));
  const returned: Array<{
    proposal: MatchProposal;
    itemRef: string;
    explanation: MatchExplanation;
  }> = [];
  for (const entry of kept) {
    const { row } = entry;
    const evidence: MatchSectionEvidence[] = row.sections;
    const rationale = buildMatchRationale(evidence);
    const reverse = plan.reverse.get(entry.ownerId);
    const explanation = buildMatchExplanation({
      retrievers: row.retrievers,
      evidence,
      fusedScore: row.fusedScore,
      rankingCount: row.rankingCount,
      minScore,
      pins: { profileVersion: row.profileVersion, jobVersion: row.jobVersion },
      // `reverse` is the value the combine used (evidence or the floor —
      // never null, so logged ≡ explained ≡ scored); `windowed` says whether
      // it was evidence: the counterpart's own stored ranking holds the source.
      reciprocal: {
        forward: row.forwardScore,
        reverse: reverse ?? RECIPROCAL_REVERSE_FLOOR,
        combined: entry.score,
        windowed: reverse !== undefined,
      },
      stages,
    });
    // `itemRef` is stamped here, not in `buildProposal`, so the proposal's ref
    // and the logged impression's `item_ref` are one value by construction
    // (job id or subject_token per the direction's `loadCounterparts`).
    returned.push({
      proposal: {
        ...spec.buildProposal(plan.sourceDoc, entry.doc, entry.score, rationale),
        itemRef: entry.itemRef,
        explanation,
      },
      itemRef: entry.itemRef,
      explanation,
    });
  }

  // Exposure-or-fail: one impression per RETURNED proposal, one transaction,
  // before returning — a failed write fails the whole call (the log is the
  // one-way door; unlogged exposure is unrecoverable).
  const itemRefs = returned.map((entry) => entry.itemRef);
  const setHash = createHash("sha256").update(itemRefs.join("\n")).digest("hex");
  const occurredAt = (deps.now ?? (() => new Date()))();
  await record(
    db,
    context,
    returned.map((entry, rank) => ({
      viewerToken: spec.viewerToken,
      itemKind: spec.itemKind,
      itemRef: entry.itemRef,
      surface: spec.surface,
      rank,
      setHash,
      // The composed grammar: the base segment names the retrieve the stored
      // ranking was computed with (ADR-0103 — one table is one write, so
      // every row carries the same `retrievers`), the suffixes the active
      // optional stages — every ranking behavior stays distinguishable on one
      // log (ADR-0072), and the row's own `rankerVersion` is this same base
      // id by construction (`match-precompute.ts` aliases it).
      rankerVersion: matchRankerVersion(firstRow.retrievers, stages),
      score: entry.proposal.score,
      // Use the returned explanation for the impression, but strip snippets before
      // logging. Include the served job ID so the report can recover the pair.
      context: {
        explanation: matchExplanationToCapture(entry.explanation),
        ...(spec.exposureContext ?? {}),
      },
      provenance: "observed" as const,
      occurredAt,
    })),
  );

  return returned.map((entry) => entry.proposal);
}
