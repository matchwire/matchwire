import { ownerBestByFirstHit, QueryEmbeddingUnavailableError } from "./search-shared";
import { createHash } from "node:crypto";
import {
  CANDIDATE_OR_ENGINE_VIEWER,
  type AnyDb,
  type IsOrganizationExcluded,
  getJobPostingsByIds,
  JOB_POSTING_KEYED_FETCH_MAX_IDS,
  type JobPostingRecord,
  listPublishedJobIdsForOrganizations,
  ORGANIZATION_SEARCH_MAX_LIMIT,
  QUERY_EMBEDDING_TIMEOUT_MS,
  recordImpressions,
  resolveOrganizationsByName,
  withTransaction,
} from "@matchwire/db";
import { type JobSearchFacets, type JobSearchHit, matchesJobSearchFacets } from "@matchwire/schema";
import { fetchDenseChunkPool } from "./dense-retrieval";
import { DegradedEmbeddingResponseError, embedTexts } from "./embed";
import type { RecordImpressionsFn } from "./match";
import type { EmbedTexts } from "./reindex";

/**
 * The job-level free-word search seam composes two lanes over published
 * postings — a company-name lane (the whole query IS a registered name,
 * official or declared, up to spelling and legal-form variance — never a
 * word merely contained in one) and dense chunk retrieval aggregated to OWNER (job)
 * level — facet-filtered, and logged through the ONE `recordImpressions`
 * choke point at the moment of return (exposure-or-fail, ADR-0072). The seam
 * lives here — not in a web loader — because the engine is the one place
 * that knows the final ranked set; MCP callers reuse it unchanged.
 */

/**
 * Identifies this ranking pipeline in the impressions log (ADR-0072: a
 * changed ordering is a new id). The hybrid (BM25/RRF) or reranked query
 * lane (ADR-0021's gated upgrade) bumps it without touching call sites.
 */
export const JOB_SEARCH_RANKER_VERSION = "job-search:company-name+dense-owner:3";

/** The impressions `context` a company-name-lane row carries; dense rows carry none. */
export const JOB_SEARCH_COMPANY_NAME_LANE = "company_name";

export interface SearchJobsForViewerInput {
  /** The free-word query to embed and search with. */
  query: string;
  /** The viewing person's `subject_token` — required: exposure must be attributable. */
  viewerToken: string;
  /** Where the results are shown, for the impressions log. Default `"job-search"`. */
  surface?: string;
  /** Max hits to return. Default 10. */
  limit?: number;
  /** Facet filter: each provided facet must be present and match. */
  facets?: JobSearchFacets;
  /**
   * The candidate face's organization exclusion (ADR-0133): whether a
   * posting's organization is taking new relationships now is the caller's
   * answer, asked once per owning organization of the loaded postings and
   * applied where the published-only belt is — before facets, the cut and
   * the log — on BOTH lanes, so an excluded company's name query and its
   * dense hits alike come back silent. A set excludes only those jobs from
   * that owner. Absent = nothing is asked.
   */
  isOrganizationExcluded?: (organizationId: string) => ReturnType<IsOrganizationExcluded>;
}

/** Injectable seams (defaults are the real ones), the `MatchDeps` pattern. */
export interface JobSearchDeps {
  /** The query-embedding seam. Default {@link embedTexts} (needs `OPENAI_API_KEY`). */
  embed?: EmbedTexts;
  /**
   * How long the search waits on `embed` for the query vector. Default
   * `QUERY_EMBEDDING_TIMEOUT_MS` (`@matchwire/db`); a test passes a shorter one.
   */
  queryEmbeddingTimeoutMs?: number;
  /** The impressions writer. Default `recordImpressions` (`@matchwire/db`). */
  recordImpressions?: RecordImpressionsFn;
  /** The impression-time clock. Default `() => new Date()`. */
  now?: () => Date;
}

/**
 * Free-word search over the market's PUBLISHED postings, as ranked
 * `JobSearchHit[]` in two partitions (`limit` default 10): the company-name
 * lane first, then dense.
 *
 * Pipeline: embed the query once (unavailable → the typed error, nothing
 * logged — the lane never runs alone) → company-name lane: the whole query
 * through the ONE certain-match name resolution the refusal binding also
 * reads (official names and declared known names alike, ADR-0203 decision 3 —
 * consumed passively, the match vocabulary is that read's; a word merely
 * contained in names leaves the lane silent), then the matched companies'
 * published posting ids newest first → dense chunk retrieval (`source: "job"`,
 * service-global, over-fetched to survive owner-dedupe and facet filtering)
 * aggregated to owner level (score = best chunk similarity, snippet = that
 * chunk's text with the current employer name for generated titles)
 * → load every candidate posting via the ADR-0082 choke point
 * and drop any job whose `publishedAt` is null (belt to the zero-chunks
 * brace; the lane's read and the dense pool have already left out a job that
 * stopped recruiting, ADR-0234) → apply `facets` to BOTH partitions → lane partition (publication
 * desc — a name query has no relevance gradient; `score` 1, `snippet` the
 * name that matched, `matchedName` only when a declared name did) followed
 * by the dense partition (score desc, jobId tiebreak) minus the lane's jobs
 * → cut to `limit` → record exactly one impression per returned hit in one
 * call, lane rows carrying `context.lane`. Facets and dedupe apply BEFORE
 * the cut and before logging, so the logged set is byte-identical to the
 * returned set. An empty result set logs nothing and returns `[]`; a failed
 * impressions write fails the whole call (exposure-or-fail).
 */
export async function searchJobsForViewer(
  db: AnyDb,
  input: SearchJobsForViewerInput,
  deps: JobSearchDeps = {},
): Promise<JobSearchHit[]> {
  const embed = deps.embed ?? embedTexts;
  const queryEmbeddingTimeoutMs = deps.queryEmbeddingTimeoutMs ?? QUERY_EMBEDDING_TIMEOUT_MS;
  const record = deps.recordImpressions ?? recordImpressions;
  const now = deps.now ?? (() => new Date());
  const surface = input.surface ?? "job-search";
  const limit = input.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1) {
    // A negative limit would silently mis-slice (and then LOG) a wrong set.
    throw new RangeError("limit must be a positive integer");
  }

  let queryEmbedding: number[] | undefined;
  try {
    [queryEmbedding] = await embed([input.query], {
      abortSignal: AbortSignal.timeout(queryEmbeddingTimeoutMs),
    });
  } catch (cause) {
    throw new QueryEmbeddingUnavailableError(cause);
  }
  if (queryEmbedding === undefined) {
    // One text in, no vector out: a broken provider response, not "no results".
    throw new QueryEmbeddingUnavailableError(
      new DegradedEmbeddingResponseError("embedder returned no vector"),
    );
  }
  const embedding = queryEmbedding;

  // Over-fetch so owner-dedupe and facet filtering cannot starve the final cut.
  const poolSize = limit * 10;

  // Company-name lane: silent unless the whole query IS a registered company's name.
  const companies = await resolveOrganizationsByName(db, {
    name: input.query,
    limit: ORGANIZATION_SEARCH_MAX_LIMIT,
  });
  const companyById = new Map(companies.map((company) => [company.id, company] as const));
  const laneRows =
    companies.length === 0
      ? []
      : await listPublishedJobIdsForOrganizations(db, {
          organizationIds: [...companyById.keys()],
          limit: poolSize,
        });

  // Retrieve: dense chunk ranking, service-global, deterministic (similarity
  // desc, chunk id tiebreak) through the shared HNSW-eligible fetch.
  const chunkHits = await withTransaction(db, (tx) =>
    fetchDenseChunkPool(tx, { embedding, source: "job", limit: poolSize }),
  );

  // Aggregate to owner level: chunks arrive
  // best-first, so the first chunk seen per owner IS its best chunk.
  const bestByOwner = ownerBestByFirstHit(chunkHits);
  const candidateIds = [...new Set([...laneRows.map((row) => row.jobId), ...bestByOwner.keys()])];
  if (candidateIds.length === 0) return [];

  // Load postings through the ADR-0082 choke point; published only (belt —
  // drafts already converge to zero chunks), facets BEFORE the cut. The keyed
  // fetch (ADR-0100) loads only the lane's and the ranked owners' ids —
  // O(result set), ≤ 2 × poolSize by retrieval — never the organization-wide
  // full scan. A large limit makes that exceed the per-call id cap, so
  // slice; one slice (one call) in the common case. Each slice is its own
  // transaction — a >cap owner set reads a non-single-snapshot map under
  // concurrent posting writes, which only staleness-shifts posting fields.
  const owners: JobPostingRecord[] = [];
  for (let i = 0; i < candidateIds.length; i += JOB_POSTING_KEYED_FETCH_MAX_IDS) {
    owners.push(
      ...(await getJobPostingsByIds(
        db,
        // Service-global by construction: this search serves the market, not
        // one employer (ADR-0070).
        null,
        CANDIDATE_OR_ENGINE_VIEWER,
        candidateIds.slice(i, i + JOB_POSTING_KEYED_FETCH_MAX_IDS),
        "current",
      )),
    );
  }
  // The organization exclusion sits on the same belt: each owning
  // organization of the published rows is asked exactly once, and its
  // postings leave the pool before facets, the cut and the log see them.
  const published = owners.filter((row) => row.publishedAt !== null);
  const exclusions = new Map<string, boolean | ReadonlySet<string>>();
  if (input.isOrganizationExcluded !== undefined) {
    for (const organizationId of new Set(published.map((row) => row.organizationId))) {
      exclusions.set(organizationId, await input.isOrganizationExcluded(organizationId));
    }
  }
  const postings = new Map(
    published
      .filter(({ organizationId, jobId }) => {
        const excluded = exclusions.get(organizationId);
        return !excluded || (excluded !== true && !excluded.has(jobId));
      })
      .map((row) => [row.jobId, row.posting] as const),
  );
  const admitted = (jobId: string) => {
    const job = postings.get(jobId);
    if (job === undefined) return undefined;
    if (input.facets !== undefined && !matchesJobSearchFacets(job, input.facets)) return undefined;
    return job;
  };

  // Lane partition: the read's own order (publication desc, id desc). The
  // evidence is the name that matched — the declared name when the official
  // name did not itself cover the query (the search's attribution rule),
  // else the official name — and `score` 1 marks the partition.
  const laneHits: JobSearchHit[] = [];
  const laneJobIds = new Set<string>();
  for (const row of laneRows) {
    const job = admitted(row.jobId);
    const company = companyById.get(row.organizationId);
    if (job === undefined || company === undefined) continue;
    laneJobIds.add(row.jobId);
    laneHits.push({
      jobId: row.jobId,
      job,
      score: 1,
      snippet: company.matchedName ?? company.name,
      ...(company.matchedName !== undefined && { matchedName: company.matchedName }),
    });
  }
  const denseHits: JobSearchHit[] = [...bestByOwner.entries()]
    .flatMap(([jobId, best]) => {
      if (laneJobIds.has(jobId)) return [];
      const job = admitted(jobId);
      if (job === undefined) return [];
      // The title chunk includes the name at indexing time. Keep quotations
      // from employer-written text intact, even if they mention an old name.
      const snippet =
        best.section === "title" ? `${job.title} @ ${job.hiringOrganization.name}` : best.snippet;
      return [{ jobId, job, score: best.score, snippet }];
    })
    .sort((a, b) => b.score - a.score || a.jobId.localeCompare(b.jobId));
  const hits = [...laneHits, ...denseHits].slice(0, limit);
  if (hits.length === 0) return [];

  // Exposure-or-fail: one impression per RETURNED hit, one call, before
  // returning — the logged set is byte-identical to the returned set.
  const setHash = createHash("sha256")
    .update(hits.map((hit) => hit.jobId).join("\n"))
    .digest("hex");
  const occurredAt = now();
  await record(
    db,
    // Each exposure is attributed to the job it showed, never to the reader.
    null,
    hits.map((hit, rank) => ({
      viewerToken: input.viewerToken,
      itemKind: "job" as const,
      itemRef: hit.jobId,
      surface,
      rank,
      setHash,
      rankerVersion: JOB_SEARCH_RANKER_VERSION,
      score: hit.score,
      // Which rows the lane put there — the ranker id names the pipeline,
      // the row names its partition (PII-free, the candidate-similar shape).
      ...(laneJobIds.has(hit.jobId) && { context: { lane: JOB_SEARCH_COMPANY_NAME_LANE } }),
      provenance: "observed" as const,
      occurredAt,
    })),
  );

  return hits;
}
