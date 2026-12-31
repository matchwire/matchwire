import type { Transaction } from "@matchwire/db";
import { sql } from "drizzle-orm";

/**
 * BM25 capability detection for the match path (ADR-0103).
 *
 * pg_search is an OPTIONAL accelerator, never a hard dependency of any deploy
 * path: deployed databases (Railway pgvector per ADR-0088, Neon per ADR-0029)
 * ship without it, and the BM25 DDL (`packages/db/paradedb/0001_bm25_index.sql`)
 * stays outside the drizzle migration chain by design. The match engine asks
 * ONCE per process whether the capability (extension + `chunks_bm25_idx`) is
 * present and gates its BM25 leg on the answer — probe-first, never
 * try/catch around `@@@` (a failed statement aborts the surrounding transaction,
 * and error-driven mode selection masks genuine outages).
 *
 * The cache is a module-level memo (one process talks to one database);
 * applying the BM25 SQL later takes effect on the next process start. This
 * restart-only invalidation is documented in
 * `packages/db/paradedb/README.md`.
 */

/** The probe seam: answers whether the BM25 capability is present. */
export type Bm25CapabilityProbe = (tx: Transaction) => Promise<boolean>;

/**
 * The real probe: one catalog query inside the transaction the retrieve
 * already holds. Capability = the `pg_search` extension is installed AND the
 * `chunks_bm25_idx` index exists (the extension alone cannot serve `@@@` on
 * `chunks`; the index cannot exist without the extension, but checking both
 * keeps the definition self-evident). A probe failure PROPAGATES — a database
 * that cannot answer catalog queries is down; never guess a mode.
 */
export const probeBm25Capability: Bm25CapabilityProbe = async (tx) => {
  const result = await tx.execute(sql`
    SELECT (
      EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_search')
      AND EXISTS (SELECT 1 FROM pg_class WHERE relname = 'chunks_bm25_idx' AND relkind = 'i')
    ) AS capable
  `);
  return Boolean((result.rows[0] as { capable?: unknown } | undefined)?.capable);
};

let memo: boolean | undefined;

/**
 * Memoized capability check: the first call runs the probe (injectable for
 * tests via the {@link Bm25CapabilityProbe} seam), every later call answers
 * from the process-level memo — steady-state matching issues no extra probe
 * queries. A thrown probe caches nothing, so a transient failure never pins
 * a wrong mode.
 */
export async function hasBm25Capability(
  tx: Transaction,
  probe: Bm25CapabilityProbe = probeBm25Capability,
): Promise<boolean> {
  memo ??= await probe(tx);
  return memo;
}

/**
 * Reset the process-level memo for tests. Production invalidation is a
 * process restart, never a runtime reset.
 */
export function resetBm25CapabilityCache(): void {
  memo = undefined;
}
