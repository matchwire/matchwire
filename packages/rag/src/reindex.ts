import {
  type AnyDb,
  chunks as chunksTable,
  EMBEDDING_DIMENSIONS,
  type EmbedTextsOptions,
  jobs,
  type NewChunk,
  persons,
  type Transaction,
  withTransaction,
} from "@matchwire/db";
import { and, eq, inArray } from "drizzle-orm";
import { chunkJob, chunkResume } from "./chunk";
import {
  DegradedEmbeddingResponseError,
  EMBEDDING_MODEL,
  embeddingFailureCause,
  embedTexts,
} from "./embed";
import type { Chunk } from "./types";

/**
 * Differential re-index: make the `chunks` rows for one owner exactly
 * reflect its current canonical document — embedding only what changed.
 *
 * The source of truth is the DB row AT RUN TIME (`persons.resume` /
 * `jobs.posting`), never a document passed in a payload: N queued re-indexes
 * for one owner converge on the latest document, and no PII rides the queue.
 *
 * Three phases:
 *
 * 1. Plan (in a `withTransaction` transaction): load the owner document and its
 *    existing rows, diff them as multisets keyed by
 *    `(source, section, text, embedding_model)`.
 * 2. Embed (OUTSIDE any transaction): only the texts the diff needs — an
 *    unchanged document makes zero embedding calls, so the pipeline is
 *    idempotent under Graphile's at-least-once delivery.
 * 3. Swap (in a `withTransaction` transaction): re-verify against current state
 *    (the owner row is locked FOR UPDATE, serializing concurrent swaps) and
 *    delete-stale + insert-new atomically — a concurrent search never
 *    observes an empty or mixed owner.
 *
 * A missing owner (erased or never existed) is NOT an
 * error: leftover chunks are swept and the call returns successfully, so the
 * race "re-index enqueued before deletion, executed after" converges to zero
 * chunks instead of retrying forever.
 */

/**
 * Identifies the person to re-index. Persons are service-global, so no
 * organization rides the input.
 */
export interface ReindexPersonInput {
  personId: string;
}

/** Identifies the job to re-index within its organization. */
export interface ReindexJobInput {
  organizationId: string;
  jobId: string;
}

/** The embedding seam: `embedTexts` in production, a deterministic fake in tests. */
export type EmbedTexts = (texts: string[], options?: EmbedTextsOptions) => Promise<number[][]>;

/**
 * Typed "re-index embedding unavailable" signal: the embedding
 * provider rejected or returned a degraded response (N texts in, a different
 * vector count out). Thrown BEFORE the swap transaction, so no chunk row is
 * written or deleted; the Graphile task fails and its retry converges once
 * the provider recovers (re-index is idempotent — phase 1 re-diffs current
 * state every run). Mirrors the search lane's `QueryEmbeddingUnavailableError`.
 *
 * The message names the cause as one closed-vocabulary word
 * (`embeddingFailureCause`) and nothing else of it: Graphile Worker writes a
 * failed task's `message` to the worker log and to `last_error`, and never
 * its `cause`.
 */
export class ReindexEmbeddingUnavailableError extends Error {
  override name = "ReindexEmbeddingUnavailableError";
  constructor(cause: unknown) {
    super(
      `re-index embedding unavailable (${embeddingFailureCause(cause)}) — owner chunks cannot be updated`,
      { cause },
    );
  }
}

/** Injectable seams (defaults are the real ones). */
export interface ReindexDeps {
  embed?: EmbedTexts;
  /**
   * The embedder recorded on every row this run inserts, and the embedder an
   * existing row must have been made by to be kept. Default `EMBEDDING_MODEL`;
   * a test that swaps `embed` passes the matching id.
   */
  model?: string;
  /**
   * `true` = keep nothing: every existing row is stale and every desired
   * chunk is embedded again, whatever its record says — the `"all"` scope of
   * `rag:reembed_all`, for a deployment whose record does not match the truth.
   */
  rebuild?: boolean;
}

/** What one re-index run did to the owner's `chunks` rows. */
export interface ReindexResult {
  /** Rows newly embedded and inserted. */
  inserted: number;
  /** Stale rows deleted. */
  deleted: number;
  /**
   * Rows kept as-is (their embeddings were NOT recomputed). An embedder change
   * reads as `kept: 0` with every row deleted and inserted — the same three
   * counters, no fourth.
   */
  kept: number;
}

/** Re-index one person's resume chunks from the current `persons.resume`. */
export async function reindexPerson(
  db: AnyDb,
  input: ReindexPersonInput,
  deps: ReindexDeps = {},
): Promise<ReindexResult> {
  return reindexOwner(
    db,
    {
      ownerType: "person",
      ownerId: input.personId,
      loadDesired: async (tx) => {
        const [row] = await tx
          .select({ resume: persons.resume })
          .from(persons)
          .where(eq(persons.id, input.personId))
          .limit(1)
          .for("update");
        return row === undefined ? undefined : chunkResume(row.resume);
      },
    },
    deps,
  );
}

/** Re-index one job's posting chunks from the current `jobs.posting`. */
export async function reindexJob(
  db: AnyDb,
  input: ReindexJobInput,
  deps: ReindexDeps = {},
): Promise<ReindexResult> {
  return reindexOwner(
    db,
    {
      ownerType: "job",
      ownerId: input.jobId,
      loadDesired: async (tx) => {
        const [row] = await tx
          .select({ posting: jobs.posting, publishedAt: jobs.publishedAt })
          .from(jobs)
          .where(and(eq(jobs.id, input.jobId), eq(jobs.organizationId, input.organizationId)))
          .limit(1)
          .for("update");
        // A draft (`published_at` NULL, ADR-0082) is treated exactly
        // like a missing owner: its chunks converge to zero (the sweep). A
        // read that shows job text still checks publication itself.
        if (row === undefined || row.publishedAt === null) return undefined;
        return chunkJob(row.posting);
      },
    },
    deps,
  );
}

interface OwnerSpec {
  ownerType: "person" | "job";
  ownerId: string;
  /**
   * Load the owner's current document and chunk it. `undefined` = owner
   * invisible (erased / never existed / not published).
   */
  loadDesired(tx: Transaction): Promise<Chunk[] | undefined>;
}

interface ExistingRow {
  id: string;
  source: string;
  section: string;
  text: string;
  embeddingModel: string;
}

interface ChunkDiff {
  /** Desired chunks with no existing row to keep — embed and insert these. */
  toInsert: Chunk[];
  /** Existing rows still wanted — kept untouched. */
  keptIds: string[];
  /** Existing rows no longer wanted — delete these. */
  staleIds: string[];
}

async function reindexOwner(db: AnyDb, spec: OwnerSpec, deps: ReindexDeps): Promise<ReindexResult> {
  const embed = deps.embed ?? embedTexts;
  const model = deps.model ?? EMBEDDING_MODEL;
  const rebuild = deps.rebuild === true;
  const planDiff = (existing: ExistingRow[], desired: Chunk[]) =>
    diffChunks(existing, desired, { model, rebuild });

  // Phase 1 — plan: diff the current rows against the desired chunk multiset.
  const plan = await withTransaction(db, async (tx) => {
    const desired = await spec.loadDesired(tx);
    if (desired === undefined) {
      return { swept: true as const, deleted: await sweepOwner(tx, spec) };
    }
    return { swept: false as const, diff: planDiff(await loadExisting(tx, spec), desired) };
  });
  if (plan.swept) return { inserted: 0, deleted: plan.deleted, kept: 0 };

  // Phase 2 — embed, outside any transaction: only what the diff needs.
  const missingTexts = [...new Set(plan.diff.toInsert.map((chunk) => chunk.text))];
  let embeddings: number[][] = [];
  if (missingTexts.length > 0) {
    try {
      embeddings = await embed(missingTexts);
    } catch (cause) {
      throw new ReindexEmbeddingUnavailableError(cause);
    }
    if (embeddings.length !== missingTexts.length) {
      // N texts in, a different vector count out: a degraded provider
      // response, not "those chunks don't exist". Failing here puts the task
      // on Graphile's retry; skipping instead would persist owner chunks
      // invisible to search until the next document update.
      throw new ReindexEmbeddingUnavailableError(
        new DegradedEmbeddingResponseError(
          `embedder returned a wrong vector count (requested ${missingTexts.length}, got ${embeddings.length})`,
        ),
      );
    }
    const narrow = embeddings.find((vector) => vector.length !== EMBEDDING_DIMENSIONS);
    if (narrow !== undefined) {
      // A vector of another width is the same degraded-provider signal as a
      // wrong count: the record would claim `EMBEDDING_DIMENSIONS` for a
      // vector the column cannot hold (the INSERT would refuse it anyway,
      // after the stale DELETE ran — fail before the swap instead).
      throw new ReindexEmbeddingUnavailableError(
        new DegradedEmbeddingResponseError(
          `embedder returned a ${narrow.length}-dimension vector; the column is ${EMBEDDING_DIMENSIONS}`,
        ),
      );
    }
  }
  const embeddingByText = new Map<string, number[]>();
  for (let i = 0; i < missingTexts.length; i++) {
    const text = missingTexts[i];
    const embedding = embeddings[i];
    if (text !== undefined && embedding !== undefined) embeddingByText.set(text, embedding);
  }

  // Phase 3 — swap: re-verify against current state, then replace atomically.
  return await withTransaction(db, async (tx) => {
    const desired = await spec.loadDesired(tx); // FOR UPDATE serializes concurrent swaps.
    if (desired === undefined) {
      // Owner erased between phases — same converging sweep as phase 1.
      return { inserted: 0, deleted: await sweepOwner(tx, spec), kept: 0 };
    }
    const diff = planDiff(await loadExisting(tx, spec), desired);
    const rows: NewChunk[] = [];
    for (const chunk of diff.toInsert) {
      const embedding = embeddingByText.get(chunk.text);
      // Only texts phase 2 never saw reach this branch (the count check
      // above makes `embeddingByText` cover every phase-2 text): a document
      // updated between phases may want new texts — skip them; the update's
      // own enqueued re-index converges the rest (at-least-once +
      // last-writer-re-reads = eventual exactness).
      if (embedding === undefined) continue;
      rows.push({
        ownerType: spec.ownerType,
        ownerId: spec.ownerId,
        source: chunk.metadata.source,
        section: chunk.metadata.section,
        text: chunk.text,
        embedding,
        embeddingModel: model,
        embeddingDims: EMBEDDING_DIMENSIONS,
      });
    }
    if (diff.staleIds.length > 0) {
      await tx.delete(chunksTable).where(inArray(chunksTable.id, diff.staleIds));
    }
    if (rows.length > 0) {
      await tx.insert(chunksTable).values(rows);
    }
    return { inserted: rows.length, deleted: diff.staleIds.length, kept: diff.keptIds.length };
  });
}

async function sweepOwner(tx: Transaction, spec: OwnerSpec): Promise<number> {
  const deleted = await tx
    .delete(chunksTable)
    .where(and(eq(chunksTable.ownerType, spec.ownerType), eq(chunksTable.ownerId, spec.ownerId)))
    .returning({ id: chunksTable.id });
  return deleted.length;
}

async function loadExisting(tx: Transaction, spec: OwnerSpec): Promise<ExistingRow[]> {
  return await tx
    .select({
      id: chunksTable.id,
      source: chunksTable.source,
      section: chunksTable.section,
      text: chunksTable.text,
      embeddingModel: chunksTable.embeddingModel,
    })
    .from(chunksTable)
    .where(and(eq(chunksTable.ownerType, spec.ownerType), eq(chunksTable.ownerId, spec.ownerId)));
}

/**
 * Multiset diff keyed by `(source, section, text, embedding_model)` —
 * position is NOT identity (chunk `index` restarts per section entry, so two
 * identical work entries legitimately coexist); text equality under the same
 * embedder is, and both are already stored. Each desired chunk (keyed with
 * the RUNNING embedder) consumes at most one existing row with the same key;
 * the leftovers on either side are the diff. So a row another embedder made
 * never matches, whatever its text: an embedder change re-embeds the whole
 * document through the ordinary swap. `rebuild` empties the pools
 * first — every existing row stale, every desired chunk inserted.
 * `embedding_dims` is not in the key: the column holds one width, so a row
 * of another width cannot exist until the migration that changes it.
 */
function diffChunks(
  existing: ExistingRow[],
  desired: Chunk[],
  { model, rebuild }: { model: string; rebuild: boolean },
): ChunkDiff {
  const pools = new Map<string, string[]>();
  const staleIds: string[] = [];
  for (const row of existing) {
    if (rebuild) {
      staleIds.push(row.id);
      continue;
    }
    const key = chunkKey(row.source, row.section, row.text, row.embeddingModel);
    const pool = pools.get(key);
    if (pool === undefined) {
      pools.set(key, [row.id]);
    } else {
      pool.push(row.id);
    }
  }

  const toInsert: Chunk[] = [];
  const keptIds: string[] = [];
  for (const chunk of desired) {
    const id = pools
      .get(chunkKey(chunk.metadata.source, chunk.metadata.section, chunk.text, model))
      ?.pop();
    if (id === undefined) {
      toInsert.push(chunk);
    } else {
      keptIds.push(id);
    }
  }

  staleIds.push(...[...pools.values()].flat());
  return { toInsert, keptIds, staleIds };
}

function chunkKey(source: string, section: string, text: string, model: string): string {
  return JSON.stringify([source, section, text, model]);
}
