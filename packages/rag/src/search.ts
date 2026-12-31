import { createHash } from "node:crypto";
import {
  type AnyDb,
  CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS,
  getPersonTokensByIds,
  QUERY_EMBEDDING_TIMEOUT_MS,
  recordImpressions,
  resolveCandidateIdentities,
  withTransaction,
} from "@matchwire/db";
import type { DisclosureContext } from "@matchwire/schema";
import { fetchDenseChunkPool } from "./dense-retrieval";
import { DegradedEmbeddingResponseError, embedTexts } from "./embed";
import type { RecordImpressionsFn } from "./match";
import type { EmbedTexts } from "./reindex";
import { QueryEmbeddingUnavailableError } from "./search-shared";
import type { ChunkSource } from "./types";

/**
 * The legacy chunk-level search lane uses the `(db, context, input, deps)`
 * seam, `withTransaction`, and exposure-or-fail impressions at the return boundary
 * (ADR-0072). Its wire shape remains `searchHitSchema` chunk hits.
 */

/**
 * Identifies this ranking pipeline in the impressions log. A hybrid or
 * reranked upgrade of this lane bumps it without touching call sites.
 */
export const SEARCH_RANKER_VERSION = "search:dense-chunk:1";

/** Options shared by the query lanes (kept for `hybridSearch`'s options shape). */
export interface SearchOptions {
  /** Max hits to return. Default 10. */
  limit?: number;
  /** Restrict to one document kind (metadata filter). */
  source?: ChunkSource;
}

export interface SearchInput extends SearchOptions {
  /** The free-word query to embed and search with. */
  query: string;
  /** The viewing person's `subject_token` — required: exposure must be attributable. */
  viewerToken: string;
  /** Where the results are shown, for the impressions log. Default `"search"`. */
  surface?: string;
}

export interface SearchByEmbeddingInput extends SearchOptions {
  /** The precomputed query embedding. */
  embedding: number[];
}

/** Injectable seams (defaults are the real ones), the `MatchDeps` pattern. */
export interface SearchDeps {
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

export interface SearchHit {
  /** Chunk id — the fusion key for hybrid search. */
  id: string;
  ownerType: "person" | "job";
  ownerId: string;
  section: string;
  text: string;
  similarity: number;
}

function distinctOwnerRows(hits: SearchHit[], tokens: Map<string, string>) {
  const rows: {
    itemKind: "person" | "job";
    itemRef: string;
    rank: number;
    score: number;
  }[] = [];
  const seen = new Set<string>();
  for (const [rank, hit] of hits.entries()) {
    const ownerKey = `${hit.ownerType}:${hit.ownerId}`;
    if (seen.has(ownerKey)) continue;
    seen.add(ownerKey);
    // `search` has dropped every hit whose person owner has no token.
    const itemRef = hit.ownerType === "person" ? (tokens.get(hit.ownerId) as string) : hit.ownerId;
    rows.push({ itemKind: hit.ownerType, itemRef, rank, score: hit.similarity });
  }
  return rows;
}

/**
 * Embed `input.query` and return the top-K most similar chunks (cosine),
 * optionally filtered by source, logged through the ONE `recordImpressions`
 * choke point at the moment of return (exposure-or-fail, ADR-0072).
 *
 * Pipeline: embed the query once (typed `QueryEmbeddingUnavailableError` on
 * failure — never a silent empty result) → dense chunk retrieval under
 * `withTransaction` (service-global; job chunks of published jobs only, the
 * same for every caller, the job's own organization included) → resolve person
 * owners to `subject_token`s through the bounded keyed projection (ADR-0064:
 * `persons.id` never enters capture) and DROP any chunk whose person owner
 * cannot be resolved (an exposure that cannot be recorded must not be
 * returned) → record ONE impression per distinct returned owner (the owner's
 * best chunk as the rank/score representative) in one call. The logged owner
 * set is exactly the returned chunk set's owner set. An empty result logs
 * nothing and returns `[]`; a failed impressions write fails the whole call.
 *
 * `context: null` says the caller HAS no organization (a candidate
 * credential, ADR-0070). Job hits are attributed to each posting's OWN owner
 * and are unaffected; a PERSON hit under such a caller is the wiring bug
 * `recordImpressions` already fails loud on — a candidate is never shown
 * persons (`impressions.ts`), and exposure-or-fail must not degrade into
 * exposure-without-a-log.
 */
export async function search(
  db: AnyDb,
  context: DisclosureContext | null,
  input: SearchInput,
  deps: SearchDeps = {},
): Promise<SearchHit[]> {
  const embed = deps.embed ?? embedTexts;
  const queryEmbeddingTimeoutMs = deps.queryEmbeddingTimeoutMs ?? QUERY_EMBEDDING_TIMEOUT_MS;
  const record = deps.recordImpressions ?? recordImpressions;
  const now = deps.now ?? (() => new Date());
  const surface = input.surface ?? "search";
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

  const retrieved = await searchByEmbedding(db, context, {
    embedding: queryEmbedding,
    source: input.source,
    limit,
  });
  if (retrieved.length === 0) return [];

  // Resolve person owners to subject_tokens through the bounded keyed
  // projection (ADR-0100). Job owners log their id as-is.
  const personIds = [
    ...new Set(retrieved.filter((hit) => hit.ownerType === "person").map((hit) => hit.ownerId)),
  ];
  const tokens = new Map<string, string>();
  for (let i = 0; i < personIds.length; i += CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS) {
    const slice = personIds.slice(i, i + CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS);
    for (const [id, token] of await getPersonTokensByIds(db, slice)) {
      tokens.set(id, token);
    }
  }
  // Drop chunks whose person owner vanished between retrieval and resolution
  // (concurrent erasure): an unrecordable exposure is not returned, so the
  // returned set and the logged set stay byte-identical.
  const resolvable = retrieved.filter(
    (hit) => hit.ownerType !== "person" || tokens.has(hit.ownerId),
  );
  if (resolvable.length === 0) return [];

  // The consent fold (ADR-0200 / ADR-0067 rule 4): chunk text is
  // full-granularity free text — the person may have written their own name
  // into it, and the resume's first chunk embeds `basics.name` by
  // construction — so below an active full grant the HIT ITSELF drops
  // (`projectSnippet` semantics: hidden, never degraded). The drop runs
  // BEFORE the exposure write, so the logged set stays the returned set.
  let hits = resolvable;
  if (context !== null && personIds.length > 0) {
    const identities = await resolveCandidateIdentities(db, context, [...tokens.values()]);
    hits = resolvable.filter(
      (hit) =>
        hit.ownerType !== "person" ||
        identities.get(tokens.get(hit.ownerId) as string)?.level === "full",
    );
  }
  if (hits.length === 0) return [];

  // Exposure-or-fail: ONE impression per distinct returned owner (chunk-level
  // rows would duplicate the same owner's exposure — ADR-0072's "1 returned
  // proposal = 1 row" spirit). Chunks arrive best-first, so the first chunk
  // seen per owner IS its best: its return position is the rank, its
  // similarity the score.
  const rows = distinctOwnerRows(hits, tokens);
  const setHash = createHash("sha256")
    .update(rows.map((row) => row.itemRef).join("\n"))
    .digest("hex");
  const occurredAt = now();
  await record(
    db,
    context,
    rows.map((row) => ({
      viewerToken: input.viewerToken,
      itemKind: row.itemKind,
      itemRef: row.itemRef,
      surface,
      rank: row.rank,
      setHash,
      rankerVersion: SEARCH_RANKER_VERSION,
      score: row.score,
      provenance: "observed" as const,
      occurredAt,
    })),
  );

  return hits;
}

/**
 * Top-K chunks by cosine similarity to a precomputed query embedding,
 * service-global over the shared chunk corpus, inside `withTransaction`. Job
 * chunks come from published jobs only.
 *
 * Package-internal embedded-query retrieval primitive for
 * `search()` / `hybridSearch` / tests. Deliberately NOT exported from the
 * package index — it records no impressions, so wiring it directly to a
 * surface would create an unlogged exposure path (ADR-0072). `_context` and
 * `_deps` are accepted for lane-shape uniformity with
 * `(db, context, input, deps)`; the primitive consumes neither today.
 */
export async function searchByEmbedding(
  db: AnyDb,
  _context: DisclosureContext | null,
  input: SearchByEmbeddingInput,
  _deps: SearchDeps = {},
): Promise<SearchHit[]> {
  const limit = input.limit ?? 10;

  // The shared HNSW-eligible fetch uses raw distance ASC in SQL, then a
  // deterministic (similarity desc, chunk id tiebreak) re-sort in memory.
  return await withTransaction(db, (tx) =>
    fetchDenseChunkPool(tx, {
      embedding: input.embedding,
      source: input.source,
      limit,
    }),
  );
}
