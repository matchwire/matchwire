import { createHash } from "node:crypto";
import { EMBEDDING_DIMENSIONS, type EmbedTextsOptions } from "@matchwire/db";
import { EMBEDDING_MODEL, type EmbedTexts, embedTexts } from "@matchwire/rag";

/**
 * How long one person's query embedding is reused: one stay on `/search`
 * (read the results, save a few, change a condition, come back from a
 * posting) and no longer.
 */
export const QUERY_EMBEDDING_MEMO_TTL_MS = 10 * 60 * 1000;

/** How many embeddings one process keeps: 256 vectors of 1536 numbers are a few megabytes. */
export const QUERY_EMBEDDING_MEMO_MAX_ENTRIES = 256;

/**
 * The memo's key: a SHA-256 over the person, the embedding model and the
 * query. The person is in it so one person's search never answers another's
 * (how fast a read comes back would otherwise say whether someone searched
 * the same words lately); the model is in it so a vector from one model is
 * never handed to a search running on another; and the query is only ever
 * held as this digest — the words a person typed are not kept.
 */
export function queryEmbeddingMemoKey(personId: string, model: string, query: string): string {
  return createHash("sha256")
    .update(JSON.stringify([personId, model, query]))
    .digest("hex");
}

export interface QueryEmbeddingMemoOptions {
  /** The embedder a miss asks. Default `embedTexts` (`@matchwire/rag`). */
  embed?: EmbedTexts;
  /** The embedding model in effect, read on every call. Default `EMBEDDING_MODEL`. */
  model?: () => string;
  /** The clock, in epoch milliseconds. Default `Date.now`. */
  now?: () => number;
  ttlMs?: number;
  maxEntries?: number;
}

/**
 * The query embeddings `/search` has asked for lately, kept inside this web
 * process so a re-read of the same person's same search (after a save, a
 * settings save, a condition change, a tab, back, reload) does not ask the
 * embedding provider again (ADR-0018 §Cache boundary).
 *
 * It holds the query's VECTOR and nothing after it: the index read, the
 * facets, the ranking and the impression write run on every read exactly as
 * without it, so what a read returns and what it logs do not change
 * (ADR-0072). It is not a store: nothing leaves the process, an entry is
 * never served after {@link QUERY_EMBEDDING_MEMO_TTL_MS}, is dropped by the
 * next call after that, and is gone with the process. With several web
 * processes each keeps its own, and a read that lands on another process
 * asks once, as before.
 *
 * A failed or unusable answer is never kept: the next read asks again. Two
 * reads of one key at the same moment share one request, so they share its
 * failure too, and the read after them asks afresh. The options a read hands
 * the seam (the signal of its time limit) go to the embedder with the request
 * that the read starts; a read that joins a request under way shares it as
 * it is.
 */
export class QueryEmbeddingMemo {
  private readonly embed: EmbedTexts;
  private readonly model: () => string;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  /** Insertion order is expiry order: one TTL for every entry, never renewed by a hit. */
  private readonly entries = new Map<string, { expiresAt: number; vector: number[] }>();
  private readonly inFlight = new Map<string, Promise<number[] | undefined>>();

  constructor(options: QueryEmbeddingMemoOptions = {}) {
    this.embed = options.embed ?? embedTexts;
    this.model = options.model ?? (() => EMBEDDING_MODEL);
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? QUERY_EMBEDDING_MEMO_TTL_MS;
    this.maxEntries = options.maxEntries ?? QUERY_EMBEDDING_MEMO_MAX_ENTRIES;
  }

  /**
   * The embedding seam for one person's reads (`searchJobsForViewer`'s
   * `deps.embed`), made for the one query that seam sends: each text is
   * asked for on its own, and a text the embedder gave no vector for is left
   * out of the answer as the embedder left it out, so the caller's own check
   * reads a broken answer the way it does without the memo.
   */
  forPerson(personId: string): EmbedTexts {
    return async (texts, options) => {
      const vectors = await Promise.all(
        texts.map((text) => this.vectorFor(personId, text, options)),
      );
      return vectors.filter((vector) => vector !== undefined);
    };
  }

  private vectorFor(
    personId: string,
    text: string,
    options: EmbedTextsOptions | undefined,
  ): Promise<number[] | undefined> {
    const key = queryEmbeddingMemoKey(personId, this.model(), text);
    this.dropExpired();
    const kept = this.entries.get(key);
    if (kept !== undefined) return Promise.resolve(kept.vector);
    const pending = this.inFlight.get(key);
    if (pending !== undefined) return pending;
    const asked = this.ask(key, text, options).finally(() => {
      if (this.inFlight.get(key) === asked) this.inFlight.delete(key);
    });
    this.inFlight.set(key, asked);
    return asked;
  }

  private async ask(
    key: string,
    text: string,
    options: EmbedTextsOptions | undefined,
  ): Promise<number[] | undefined> {
    const [vector] = await this.embed([text], options);
    // Only a vector the index can read is kept; anything else goes back to
    // the caller as it came and is asked for again next time.
    if (vector !== undefined && vector.length === EMBEDDING_DIMENSIONS) this.keep(key, vector);
    return vector;
  }

  private keep(key: string, vector: number[]): void {
    this.dropExpired();
    this.entries.delete(key);
    this.entries.set(key, { expiresAt: this.now() + this.ttlMs, vector });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  private dropExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt > now) break;
      this.entries.delete(key);
    }
  }
}

/** This process's memo: the one `loadDiscovery` reads through unless a test hands it another. */
export const queryEmbeddingMemo = new QueryEmbeddingMemo();
