import type { Transaction } from "@matchwire/db";
import { sql } from "drizzle-orm";

/**
 * pgvector iterative-scan capability detection for the dense retrieval path,
 * using ADR-0103's probe-first shape.
 *
 * Once the dense ORDER BY is HNSW-eligible (raw `<=>` ASC + LIMIT), a
 * non-iterative index scan stops after `hnsw.ef_search` tuples (default 40);
 * the predicates outside the index (the embedding model and, in the
 * single-query job pool, publication) then filter that small set further, so a
 * poolSize above 40 silently under-fills. pgvector ≥ 0.8 fixes this with
 * `hnsw.iterative_scan = 'strict_order'` — exact ascending distance order,
 * scanning until the LIMIT is satisfied (bounded by `hnsw.max_scan_tuples`).
 *
 * The probe reads `pg_extension.extversion`, NOT the GUC: pgvector's GUCs
 * become visible only after its library loads in the backend (a `SHOW`
 * before the first vector operation errors with "unrecognized"), while the
 * catalog row is always there. Probe-first, never try/catch around the
 * `set_config` (a failed statement aborts the surrounding transaction,
 * ADR-0103's reasoning). The cache is a process-level memo (one process talks
 * to one database); a pgvector upgrade takes effect on the next process start —
 * restart-only invalidation, the `bm25-capability` twin's posture.
 */

/** The probe seam: answers whether iterative scan (pgvector ≥ 0.8) is available. */
export type IterativeScanProbe = (tx: Transaction) => Promise<boolean>;

/** Parse `pg_extension.extversion` (e.g. "0.8.2") and compare against 0.8. */
export function isIterativeScanVersion(extversion: string): boolean {
  const parsed = /^(\d+)\.(\d+)/.exec(extversion);
  if (parsed === null) return false;
  const major = Number(parsed[1]);
  const minor = Number(parsed[2]);
  return major > 0 || minor >= 8;
}

/**
 * The real probe: one catalog query inside the transaction the retrieve
 * already holds. Capability = the `vector` extension is installed at ≥ 0.8.
 * A probe failure PROPAGATES — a database that cannot answer catalog
 * queries is down; never guess a mode.
 */
export const probeIterativeScanCapability: IterativeScanProbe = async (tx) => {
  const result = await tx.execute(sql`
    SELECT extversion FROM pg_extension WHERE extname = 'vector'
  `);
  const extversion = (result.rows[0] as { extversion?: unknown } | undefined)?.extversion;
  return typeof extversion === "string" && isIterativeScanVersion(extversion);
};

let memo: boolean | undefined;

/**
 * Memoized capability check: the first call runs the probe (injectable for
 * tests via the {@link IterativeScanProbe} seam), every later call answers
 * from the process-level memo. A thrown probe caches nothing, so a
 * transient failure never pins a wrong mode.
 */
export async function hasIterativeScanCapability(
  tx: Transaction,
  probe: IterativeScanProbe = probeIterativeScanCapability,
): Promise<boolean> {
  memo ??= await probe(tx);
  return memo;
}

/**
 * Reset the process-level memo — TEST-ONLY. Production invalidation is a
 * process restart (the bm25-capability posture), never a runtime reset.
 */
export function resetIterativeScanCapabilityCache(): void {
  memo = undefined;
}

/** Transactions already configured — set_config is issued once per tx, not per query. */
const configured = new WeakSet<object>();

/**
 * Make this transaction's HNSW scans iterative when the capability exists:
 * `hnsw.iterative_scan = 'strict_order'`, TRANSACTION-LOCAL
 * (`set_config(..., true)` — session-scoped SET is forbidden under
 * ADR-0070's pooling posture). Idempotent per transaction (a WeakSet marker),
 * so a multi-query transaction — candidate-similar.ts issues one dense query
 * per source chunk — configures once. Before pgvector loads in the backend the
 * parameter is accepted as a placeholder and applied at library load, so
 * ordering against the first vector operation is not a concern. On
 * pgvector < 0.8 this is a no-op (current behavior, ef_search-bounded).
 */
export async function enableIterativeScan(
  tx: Transaction,
  probe: IterativeScanProbe = probeIterativeScanCapability,
): Promise<void> {
  if (configured.has(tx)) return;
  if (!(await hasIterativeScanCapability(tx, probe))) return;
  await tx.execute(sql`SELECT set_config('hnsw.iterative_scan', 'strict_order', true)`);
  configured.add(tx);
}
