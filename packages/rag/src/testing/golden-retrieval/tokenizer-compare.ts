import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunks } from "@matchwire/db";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { and, asc, eq, sql } from "drizzle-orm";
import { it } from "vitest";
import { compareNdcg } from "../../ab";
import { resetBm25CapabilityCache } from "../../bm25-capability";
import { fetchDenseChunkPool } from "../../dense-retrieval";
import { aggregateMetrics, evaluateRanking, type IrMetrics } from "../../eval";
import { bm25ChunkPoolQuery, bm25QueryFrom } from "../../match";
import { fuseRankings } from "../../rrf";
import type { ChunkSource } from "../../types";
import {
  createDenseOnlyTestDb,
  evaluateGoldenCases,
  GOLDEN_K,
  goldenMatchCases,
  type SeededGoldenCorpus,
  seedGoldenCorpus,
} from "./run";

/**
 * Run `pnpm --filter @matchwire/rag golden:tokenizers` locally with ParadeDB and a built
 * database package. Recreate the index between runs because the table supports one BM25
 * index. Score BM25 alone as well as hybrid retrieval because dense results can hide
 * lexical regressions. Compare standalone NDCG against `unicode_words` at the +5%
 * threshold (ADR-0104). Deterministic embeddings provide a stable control. Record example
 * tokenizations alongside the metrics.
 */

interface TokenizerArm {
  key: string;
  /** The indexed expression over `chunks.text` — the ONLY thing an arm varies. */
  textExpr: string;
}

const ARMS: TokenizerArm[] = [
  // pg_search 0.24 CREATE INDEX default: Unicode word-boundary segmentation
  // (CJK degrades to one-character unigrams) — the shipped 0001_bm25_index.sql
  // behavior under audit.
  { key: "unicode_words", textExpr: "text" },
  { key: "icu", textExpr: "(text::pdb.icu)" },
  { key: "lindera_japanese", textExpr: "(text::pdb.lindera('japanese'))" },
];

/** Same transactional drop-and-recreate shape as 0001_bm25_index.sql. */
async function recreateBm25Index(t: TestDb, arm: TokenizerArm): Promise<void> {
  await t.db.execute(
    sql.raw(
      `BEGIN;
       DROP INDEX IF EXISTS chunks_bm25_idx;
       CREATE INDEX chunks_bm25_idx ON chunks
       USING bm25 (id, ${arm.textExpr}, (source::pdb.literal))
       WITH (key_field = 'id');
       COMMIT;`,
    ),
  );
}

/** Include terms that are easy to split incorrectly. */
const TOKENIZE_SAMPLES = [
  "機械学習エンジニア",
  "中学習字教室の講師",
  "基本情報技術者",
  "鶴亀電機製作所",
  "React と TypeScript",
];

async function tokenizeSamples(t: TestDb, arm: TokenizerArm): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const sample of TOKENIZE_SAMPLES) {
    const fn =
      arm.key === "unicode_words"
        ? sql`pdb.tokenize_unicode_words(${sample})`
        : arm.key === "icu"
          ? sql`pdb.tokenize_icu(${sample}::pdb.icu)`
          : sql`pdb.tokenize_lindera(${sample}::pdb.lindera('japanese'))`;
    const result = await t.db.execute(sql`SELECT ${fn} AS tokens`);
    out[sample] = (result.rows[0] as { tokens: string[] }).tokens;
  }
  return out;
}

/** This script's own pool size. The precompute's is `MATCH_PRECOMPUTE_POOL`. */
const POOL_SIZE = GOLDEN_K * 4;

/** Corpus-ref labels for ranked ids — the report must be readable without a DB. */
function refByIdMap(seeded: SeededGoldenCorpus): Map<string, string> {
  const map = new Map<string, string>();
  for (const [ref, id] of seeded.personIdByRef) map.set(id, ref);
  for (const [ref, id] of seeded.jobIdByRef) map.set(id, ref);
  return map;
}

/** Per-case leg-only result: metrics plus the ranked refs that produced them. */
type LegPerCase = { caseId: string; retrievedRefs: string[] } & IrMetrics;

/**
 * Score every golden matching case through ONE retrieval leg alone: for each of the
 * query owner's chunks (deterministic section/text order), rank counterpart
 * owners with the engine's `bm25QueryFrom` and the single-query siblings of
 * its batches — `bm25ChunkPoolQuery` for the lexical leg, `fetchDenseChunkPool`
 * for the dense leg — collapse to first-seen owner order, and RRF-fuse: the
 * precompute's retrieve and fuse minus the other leg. Rankings are owner ids (not
 * subject tokens): this bypasses the propose stage, so the comparison stays
 * in corpus-id space on both sides. The ranked refs ride along so a
 * degraded case is diagnosable straight from the report.
 */
async function evaluateLegOnly(
  t: TestDb,
  seeded: SeededGoldenCorpus,
  leg: "bm25" | "dense",
): Promise<{
  perCase: LegPerCase[];
  /** How many query chunks produced a non-empty ranking — the leg's coverage. */
  coverage: { queryChunks: number; contributingRankings: number };
}> {
  const refById = refByIdMap(seeded);
  const perCase: LegPerCase[] = [];
  const coverage = { queryChunks: 0, contributingRankings: 0 };
  for (const goldenCase of goldenMatchCases) {
    const personToJobs = goldenCase.direction === "person->jobs";
    const querySource: ChunkSource = personToJobs ? "resume" : "job";
    const counterpartSource: ChunkSource = personToJobs ? "job" : "resume";
    const queryOwnerId = personToJobs
      ? seeded.personIdByRef.get(goldenCase.queryRef)
      : seeded.jobIdByRef.get(goldenCase.queryRef);
    if (queryOwnerId === undefined) throw new Error(`unseeded query ref ${goldenCase.queryRef}`);
    const relevantIds = goldenCase.relevantRefs.map((ref) => {
      const id = personToJobs ? seeded.jobIdByRef.get(ref) : seeded.personIdByRef.get(ref);
      if (id === undefined) throw new Error(`unseeded relevant ref ${ref}`);
      return id;
    });

    // Retrieval is service-global (chunks carry no organization column); the
    // per-test database is the isolation boundary, exactly as in the engine.
    const sourceChunks = await t.db
      .select({ text: chunks.text, embedding: chunks.embedding })
      .from(chunks)
      .where(and(eq(chunks.ownerId, queryOwnerId), eq(chunks.source, querySource)))
      .orderBy(asc(chunks.section), asc(chunks.text));

    const rankings: string[][] = [];
    for (const chunk of sourceChunks) {
      coverage.queryChunks += 1;
      let ownerIdsBestFirst: string[];
      if (leg === "bm25") {
        const query = bm25QueryFrom(chunk.text);
        if (query === "") continue;
        const result = await t.db.execute(bm25ChunkPoolQuery(counterpartSource, query, POOL_SIZE));
        ownerIdsBestFirst = (result.rows as Array<{ owner_id: string }>).map((row) =>
          String(row.owner_id),
        );
      } else {
        ownerIdsBestFirst = (
          await t.db.transaction((tx) =>
            fetchDenseChunkPool(tx, {
              embedding: chunk.embedding,
              source: counterpartSource,
              limit: POOL_SIZE,
            }),
          )
        ).map((hit) => hit.ownerId);
      }
      const ownersInOrder: string[] = [];
      const seen = new Set<string>();
      for (const ownerId of ownerIdsBestFirst) {
        if (!seen.has(ownerId)) {
          seen.add(ownerId);
          ownersInOrder.push(ownerId);
        }
      }
      if (ownersInOrder.length > 0) {
        rankings.push(ownersInOrder);
        coverage.contributingRankings += 1;
      }
    }

    const retrieved = fuseRankings(rankings)
      .slice(0, GOLDEN_K)
      .map((entry) => entry.id);
    perCase.push({
      caseId: goldenCase.id,
      retrievedRefs: retrieved.map((id) => refById.get(id) ?? id),
      ...evaluateRanking(retrieved, relevantIds, GOLDEN_K),
    });
  }
  return { perCase, coverage };
}

function metricsOf(
  perCase: Array<{ caseId: string; retrievedRefs?: string[] } & IrMetrics>,
): IrMetrics[] {
  return perCase.map(({ caseId: _caseId, retrievedRefs: _refs, ...metrics }) => metrics);
}

function summarize(perCase: Array<{ caseId: string; retrievedRefs?: string[] } & IrMetrics>): {
  meanNdcg: number;
  meanHitRate: number;
  degradedCases: Array<{ caseId: string; ndcg: number; retrievedRefs?: string[] }>;
} {
  const aggregate = aggregateMetrics(metricsOf(perCase));
  return {
    meanNdcg: aggregate.ndcg,
    meanHitRate: aggregate.hitRate,
    degradedCases: perCase
      .filter((entry) => entry.ndcg < 1)
      .map((entry) => ({
        caseId: entry.caseId,
        ndcg: entry.ndcg,
        ...(entry.retrievedRefs === undefined ? {} : { retrievedRefs: entry.retrievedRefs }),
      })),
  };
}

it("measures NDCG for the default/ICU/Lindera tokenizer arms", async () => {
  // Arm-independent control: the dense leg never touches the BM25 index. The
  // engine's dense-only mode is the headline number; the leg-only dump rides
  // along so any degraded case names the intruding refs.
  resetBm25CapabilityCache();
  const denseDb = await createDenseOnlyTestDb();
  const denseSeeded = await seedGoldenCorpus(denseDb);
  const vectorOnly = (await evaluateGoldenCases(denseDb.db, denseSeeded, "vector-only-control"))
    .perCase;
  const denseLegOnly = await evaluateLegOnly(denseDb, denseSeeded, "dense");
  await denseDb.drop();

  const armResults: Array<{
    arm: string;
    hybrid: Array<{ caseId: string } & IrMetrics>;
    bm25Only: Awaited<ReturnType<typeof evaluateLegOnly>>;
    tokenization: Record<string, string[]>;
  }> = [];

  for (const arm of ARMS) {
    resetBm25CapabilityCache();
    const t = await createTestDb();
    await recreateBm25Index(t, arm);
    const seeded = await seedGoldenCorpus(t);
    const hybrid = (await evaluateGoldenCases(t.db, seeded, `hybrid:${arm.key}`)).perCase;
    const bm25Only = await evaluateLegOnly(t, seeded, "bm25");
    const tokenization = await tokenizeSamples(t, arm);
    armResults.push({ arm: arm.key, hybrid, bm25Only, tokenization });
    await t.drop();
  }

  const baseline = armResults[0];
  if (baseline === undefined || baseline.arm !== "unicode_words") {
    throw new Error("the unicode_words default must be the comparison baseline");
  }

  const report = {
    cases: goldenMatchCases.length,
    vectorOnlyControl: summarize(vectorOnly),
    denseLegOnly: { ...summarize(denseLegOnly.perCase), coverage: denseLegOnly.coverage },
    arms: armResults.map((entry) => ({
      arm: entry.arm,
      bm25Only: { ...summarize(entry.bm25Only.perCase), coverage: entry.bm25Only.coverage },
      hybrid: summarize(entry.hybrid),
      tokenization: entry.tokenization,
      adoptionGate:
        entry.arm === baseline.arm
          ? null
          : {
              // Primary signal: BM25-standalone (hybrid RRF masks the lexical leg).
              bm25Only: compareNdcg(
                metricsOf(baseline.bm25Only.perCase),
                metricsOf(entry.bm25Only.perCase),
                0.05,
              ),
              hybrid: compareNdcg(metricsOf(baseline.hybrid), metricsOf(entry.hybrid), 0.05),
            },
    })),
  };
  // File, not stdout: the vitest runner buffers/truncates test console output,
  // and a measurement whose numbers get clipped is worthless.
  const target =
    process.env.MW_TOKENIZER_REPORT ?? join(tmpdir(), "matchwire-tokenizer-compare.json");
  writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`wrote ${target}`);
}, 600_000);
