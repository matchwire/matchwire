import { createHash } from "node:crypto";
import {
  type AnyDb,
  CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS,
  type CandidateProfileListEntry,
  chunks as chunksTable,
  getCandidateProfilesByIds,
  intentViewerScopeOf,
  listOrgMemberPersonIds,
  ORG_MEMBER_KEYED_LOOKUP_MAX_IDS,
  persons,
  resolveIntentViewerScopes,
  recordImpressions,
  withTransaction,
} from "@matchwire/db";
import {
  type CandidateCardFields,
  candidateCardFields,
  type CandidateSearchFacets,
  type DisclosureContext,
  matchesCandidateSearchFacets,
  sameUuid,
} from "@matchwire/schema";
import { and, eq } from "drizzle-orm";
import { fetchDenseChunkPool } from "./dense-retrieval";
import { EMBEDDING_MODEL } from "./embed";
import { MATCH_RRF_K, normalizeMatchScore, type RecordImpressionsFn } from "./match";
import { fuseRankings } from "./rrf";
import { type OwnerBest, ownerBestByFirstHit } from "./search-shared";

/**
 * The person-as-query similarity lane: "people like this person". The reference
 * person's STORED resume chunk embeddings are the multi-query (zero
 * embedding calls — the match engine's precedent), retrieved dense-only
 * over the marketplace's resume chunks, fused with RRF at owner level,
 * excluded/filtered BEFORE the cut, projected through the shared card
 * fields, and logged through the ONE `recordImpressions` choke point at the
 * moment of return (exposure-or-fail, ADR-0072).
 *
 * The reference person's data is used as the QUERY only: no chunk text,
 * profile field, or identifier of the reference person appears in any hit
 * field — snippets always come from the RESULT person's own best-evidence
 * chunk.
 *
 * The product surfaces that consumed this seam (the web `?like=` lane and
 * its MCP similarity twin) retired with the employer search
 * surface (ADR-0134); the seam survives as an ENGINE INTERNAL — the
 * golden-retrieval suite's person->persons lane gates its ranking quality,
 * and a future engine stage may read it. It must never again back a
 * user-facing employer search surface.
 *
 * ADR-0093/0084 posture: the corpus is the same as every discovery lane
 * (ALL persons — openToWork gates intent FIELDS, not existence), and the
 * facet fold never matches a mobility facet for a closed candidate.
 */

/**
 * Identifies this ranking pipeline in the impressions log. Dense-only v1 by
 * design; a hybrid or reranked upgrade bumps it through the ADR-0104 adoption
 * gate without touching call sites.
 */
export const CANDIDATE_SIMILAR_RANKER_VERSION = "candidate-similar:content-rrf-dense:1";

/** One similarity hit — an engine-internal card shape, without a wire contract (ADR-0134). */
export type CandidateSimilarHit = CandidateCardFields & {
  personId: string;
  personToken: string;
  name: string;
  score: number;
  snippet: string;
};

export interface SimilarCandidatesForViewerInput {
  /** The reference person (persons.id) whose profile content is the query. */
  personId: string;
  /** The viewing person's `subject_token` — required: exposure must be attributable. */
  viewerToken: string;
  /** Where the results are shown, for the impressions log. Default `"candidate-similar"`. */
  surface?: string;
  /** Max hits to return. Default 10. */
  limit?: number;
  /** Facet filter through the shared `matchesCandidateSearchFacets` fold. */
  facets?: CandidateSearchFacets;
  /** Drop this person from the hits; the viewer never appears as their own match. */
  excludePersonId?: string;
  /**
   * Drop closed org members: membership ∧ ¬openToWork, the exact
   * `CandidateProfileListFilter.excludeClosedOrgMembers` semantics, applied
   * as a post-filter BEFORE the cut and the impressions log.
   */
  excludeClosedOrgMembers?: boolean;
}

/**
 * Injectable seams (defaults are the real ones). Deliberately NO `embed`
 * seam: the stored chunk embeddings ARE the query, so this lane can never
 * need a query-time embedding call.
 */
export interface SimilarCandidatesDeps {
  /** The impressions writer. Default `recordImpressions` (`@matchwire/db`). */
  recordImpressions?: RecordImpressionsFn;
  /** The impression-time clock. Default `() => new Date()`. */
  now?: () => Date;
}

function recordBestEvidence(
  ownerBest: Map<string, OwnerBest>,
  bestByOwner: Map<string, OwnerBest>,
) {
  for (const [ownerId, best] of ownerBest) {
    const previous = bestByOwner.get(ownerId);
    if (previous === undefined || best.score > previous.score) {
      bestByOwner.set(ownerId, best);
    }
  }
}

/**
 * The marketplace's candidates most similar to one reference person, as
 * ranked `CandidateSimilarHit[]` (score desc, personId tiebreak, `limit`
 * default 10).
 *
 * Pipeline: load the reference person's stored resume chunks (a missing,
 * erased, or chunk-less reference returns `[]` and logs nothing — an erased
 * person must leave no new trace) → per stored chunk, dense retrieval over
 * `source: "resume"` reduced to owner level with POSITIVE similarity only
 * ({@link ownerBestByFirstHit}, which `job-search.ts` uses too: a
 * zero-cosine stranger is not "similar", and the zero tail's chunk-id order
 * is a known nondeterminism source; dense-only — no BM25 probe, no `@@@`
 * statement, ever) → RRF fusion over the per-chunk owner rankings and
 * monotone normalization into (0, 1], snippet = the result person's
 * strongest evidence chunk → drop the reference person BEFORE the cut
 * (they trivially rank first and would permanently eat one slot) → load the
 * ranked owners through the choke-point read, build card hits (`intent`
 * only while openToWork, ADR-0084) → drop the viewer's own card and closed
 * org members when the exclusion inputs say so → apply `facets` via the
 * shared fold — all BEFORE the cut → cut to `limit` → record exactly one
 * impression per returned hit in one call (`itemRef` = subject_token, never
 * `persons.id` — ADR-0064; the impression `context` carries the reference
 * person's `subject_token` so an audit can re-ask "which query exposed
 * this"). An empty result logs nothing and returns `[]`; a failed
 * impressions write fails the whole call (exposure-or-fail). Result sets
 * are never cached, before or after the seam (ADR-0018 §Cache boundary /
 * ADR-0072).
 */
export async function similarCandidatesForViewer(
  db: AnyDb,
  context: DisclosureContext,
  input: SimilarCandidatesForViewerInput,
  deps: SimilarCandidatesDeps = {},
): Promise<CandidateSimilarHit[]> {
  const record = deps.recordImpressions ?? recordImpressions;
  const now = deps.now ?? (() => new Date());
  const surface = input.surface ?? "candidate-similar";
  const limit = input.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1) {
    // A negative limit would silently mis-slice (and then LOG) a wrong set.
    throw new RangeError("limit must be a positive integer");
  }

  // Retrieve (one transaction): the reference person's stored chunks are the
  // query — no document parsing, no embedding calls. The subject_token rides
  // along for the impressions context. Per query chunk, the shared
  // HNSW-eligible fetch arrives best-first, so `ownerBestByFirstHit`'s
  // insertion order IS that chunk's owner ranking — and it drops
  // non-positive similarity, so a zero-cosine stranger never enters any
  // ranking. Dense-only by design: no BM25 probe, no `@@@` statement, ever.
  const plan = await withTransaction(db, async (tx) => {
    const [reference] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (reference === undefined) return undefined;
    // A reference embedded by another model has no comparable chunks until the rebuild
    // reaches it.
    const sourceChunks = await tx
      .select({ embedding: chunksTable.embedding })
      .from(chunksTable)
      .where(
        and(
          eq(chunksTable.ownerType, "person"),
          eq(chunksTable.ownerId, input.personId),
          eq(chunksTable.embeddingModel, EMBEDDING_MODEL),
        ),
      )
      .orderBy(chunksTable.section, chunksTable.text, chunksTable.id);
    if (sourceChunks.length === 0) return undefined;
    // Over-fetch so the self-drop, exclusions, and facets cannot starve the cut.
    const poolSize = limit * 10;
    const rankings: string[][] = [];
    // Owner → its best evidence across ALL query chunks (highest similarity;
    // stable first-seen on ties — the deterministic snippet choice).
    const bestByOwner = new Map<string, OwnerBest>();
    for (const chunk of sourceChunks) {
      const pool = await fetchDenseChunkPool(tx, {
        embedding: chunk.embedding,
        source: "resume",
        limit: poolSize,
      });
      const ownerBest = ownerBestByFirstHit(pool);
      if (ownerBest.size === 0) continue;
      rankings.push([...ownerBest.keys()]);
      recordBestEvidence(ownerBest, bestByOwner);
    }
    return { referenceToken: reference.subjectToken, rankings, bestByOwner };
  });
  if (plan === undefined || plan.rankings.length === 0) return [];

  // Fuse the per-chunk owner rankings and normalize into (0, 1]. The
  // reference person drops HERE — before exclusions, facets, the cut, and
  // the log — so they can never eat a result slot.
  const fused = fuseRankings(plan.rankings, { k: MATCH_RRF_K });
  const rankingCount = plan.rankings.length;
  const scored = new Map<string, OwnerBest>();
  for (const entry of fused) {
    if (sameUuid(entry.id, input.personId)) continue;
    // Snippet = the RESULT person's strongest evidence chunk — never the
    // reference person's text (the leak ban is structural: reference chunks
    // exist only as query vectors here).
    const best = plan.bestByOwner.get(entry.id);
    if (best === undefined) continue; // unreachable: fused ids come from the rankings
    scored.set(entry.id, {
      score: normalizeMatchScore(entry.score, rankingCount),
      snippet: best.snippet,
    });
  }
  if (scored.size === 0) return [];

  // Load persons through the choke-point batch read (ADR-0067), sliced
  // under the per-call id cap (ADR-0100) — O(ranked owners), never an
  // organization-wide scan.
  const ownerIds = [...scored.keys()];
  const owners: CandidateProfileListEntry[] = [];
  for (let i = 0; i < ownerIds.length; i += CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS) {
    owners.push(
      ...(await getCandidateProfilesByIds(
        db,
        ownerIds.slice(i, i + CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS),
      )),
    );
  }
  const personsById = new Map(owners.map((entry) => [entry.personId, entry] as const));
  // Org membership for ranked owners, resolved BEFORE the cut, so a dropped
  // member cannot starve the top-k below `limit` while the pool still has
  // matches. This read serves ROW exclusion only (the closed-member EXCLUSION
  // under its caller flag) — the intent gate reads the batch-resolved viewer
  // scope below instead.
  const memberIds = new Set<string>();
  for (let i = 0; i < ownerIds.length; i += ORG_MEMBER_KEYED_LOOKUP_MAX_IDS) {
    const slice = ownerIds.slice(i, i + ORG_MEMBER_KEYED_LOOKUP_MAX_IDS);
    for (const personId of await listOrgMemberPersonIds(db, context, slice)) {
      memberIds.add(personId);
    }
  }
  // The cross-organization viewer geometry (ADR-0117), batch-resolved
  // through the deny-list seam: same-employer blind (both intent axes) plus
  // the person's active exclusions. The scope reaches the CARD projection
  // only — ranking, exclusion, facet filtering and the cut never read the
  // deny list: a hit stays a hit, only its `intent` key goes.
  const intentScopes = await resolveIntentViewerScopes(db, {
    personIds: ownerIds,
    viewerOrgId: context.organizationId,
  });
  const hits: CandidateSimilarHit[] = [...scored.entries()]
    .flatMap(([personId, best]) => {
      const person = personsById.get(personId);
      if (person === undefined) return [];
      if (input.excludePersonId !== undefined && sameUuid(personId, input.excludePersonId)) {
        return [];
      }
      if (
        input.excludeClosedOrgMembers === true &&
        memberIds.has(personId) &&
        person.profile.openToWork !== true
      ) {
        return [];
      }
      if (
        input.facets !== undefined &&
        !matchesCandidateSearchFacets(person.profile, input.facets)
      ) {
        return [];
      }
      // The deliberate CARD projection: name + the shared facet-relevant
      // fields (`candidateCardFields`, ADR-0084 intent gating inside) — no
      // `basics` contact data.
      return [
        {
          personId: person.personId,
          personToken: person.personToken,
          name: person.name,
          score: best.score,
          snippet: best.snippet,
          ...candidateCardFields(person.profile, intentViewerScopeOf(intentScopes, personId)),
        },
      ];
    })
    .sort((a, b) => b.score - a.score || a.personId.localeCompare(b.personId))
    .slice(0, limit);
  if (hits.length === 0) return [];

  // Exposure-or-fail: one impression per RETURNED hit, one call, before
  // returning — the logged set is byte-identical to the returned set. The
  // `context` names the query (the reference person's token, capture-layer
  // PII-free vocabulary) for fairness/audit re-asking.
  const setHash = createHash("sha256")
    .update(hits.map((hit) => hit.personToken).join("\n"))
    .digest("hex");
  const occurredAt = now();
  await record(
    db,
    context,
    hits.map((hit, rank) => ({
      viewerToken: input.viewerToken,
      itemKind: "person" as const,
      itemRef: hit.personToken,
      surface,
      rank,
      setHash,
      rankerVersion: CANDIDATE_SIMILAR_RANKER_VERSION,
      score: hit.score,
      context: { queryPersonToken: plan.referenceToken },
      provenance: "observed" as const,
      occurredAt,
    })),
  );

  return hits;
}
