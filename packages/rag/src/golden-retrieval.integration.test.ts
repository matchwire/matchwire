import { impressions } from "@matchwire/db";
import { createTestDb, type TestDb } from "@matchwire/db/testing";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetBm25CapabilityCache } from "./bm25-capability";
import { CANDIDATE_SIMILAR_RANKER_VERSION } from "./candidate-similar";
import { MATCH_RANKER_VERSION, MATCH_RANKER_VERSION_DENSE } from "./match";
import baselineJson from "./testing/golden-retrieval/baseline.json";
import {
  createDenseOnlyTestDb,
  evaluateGoldenCases,
  evaluateSimilarGoldenCases,
  seedGoldenCorpus,
  type SeededGoldenCorpus,
} from "./testing/golden-retrieval/run";
import {
  assessGoldenRegression,
  type GoldenAssessment,
  goldenBaselineSchema,
} from "./testing/golden-retrieval/regression";

/**
 * The committed corpus is seeded through the real
 * reindex pipeline (deterministic embeddings injected at the `EmbedTexts`
 * seam) and every golden case runs through the real match engine in BOTH
 * capability modes (ADR-0103): hybrid on the default harness database and
 * dense-only on a clone with pg_search/`chunks_bm25_idx` dropped. Per-case
 * IR metrics are judged against the committed baseline ledger by the pure
 * gate `assessGoldenRegression` — a drop beyond tolerance fails the PR.
 *
 * Everything is deterministic and key-free: no LLM, no embedding API. To
 * re-anchor the ledger after an intentional ranking change:
 * `pnpm --filter @matchwire/rag golden:update` (the diff is the review).
 */

// Fail loudly on a drifted ledger, never silently mis-gate.
const baseline = goldenBaselineSchema.parse(baselineJson);

function explain(assessment: GoldenAssessment): string {
  return (
    `${assessment.gate} gate failed:\n- ${assessment.reasons.join("\n- ")}\n` +
    `baseline aggregate: ${JSON.stringify(assessment.baselineAggregate)}\n` +
    `current aggregate:  ${JSON.stringify(assessment.currentAggregate)}`
  );
}

describe("golden retrieval regression gate (hybrid mode)", () => {
  let t: TestDb;
  let seeded: SeededGoldenCorpus;

  beforeAll(async () => {
    t = await createTestDb();
    seeded = await seedGoldenCorpus(t);
  });
  afterAll(async () => {
    await t.drop();
  });

  it("evaluates all golden cases under the hybrid ranker within baseline tolerance", async () => {
    resetBm25CapabilityCache();
    const current = await evaluateGoldenCases(t.db, seeded, MATCH_RANKER_VERSION);
    expect(current.perCase.map((entry) => entry.caseId)).toEqual(
      baseline.hybrid.perCase.map((entry) => entry.caseId),
    );
    const assessment = assessGoldenRegression(baseline.hybrid, current);
    expect(assessment.ok, explain(assessment)).toBe(true);
    // The engine really ran hybrid: every impression it logged carries the
    // hybrid ranker version (nothing else writes impressions in this DB).
    const stamped = await t.db
      .selectDistinct({ rankerVersion: impressions.rankerVersion })
      .from(impressions);
    expect(stamped).toEqual([{ rankerVersion: MATCH_RANKER_VERSION }]);
  });

  it("evaluates the person->persons similarity cases within the shared dense-only baseline, stamping ONLY the similar ranker on its surface", async () => {
    const current = await evaluateSimilarGoldenCases(t.db, seeded);
    expect(current.perCase.map((entry) => entry.caseId)).toEqual(
      baseline.similar.perCase.map((entry) => entry.caseId),
    );
    expect(baseline.similar.rankerVersion).toBe(CANDIDATE_SIMILAR_RANKER_VERSION);
    const assessment = assessGoldenRegression(baseline.similar, current);
    expect(assessment.ok, explain(assessment)).toBe(true);
    // The lane's own surface carries exactly the new ranker id — even on a
    // BM25-capable database the pipeline stays dense-only (ADR-0072: any
    // ranking-behavior difference must stay distinguishable on the log).
    const stamped = await t.db
      .selectDistinct({ rankerVersion: impressions.rankerVersion })
      .from(impressions)
      .where(eq(impressions.surface, "candidate-similar"));
    expect(stamped).toEqual([{ rankerVersion: CANDIDATE_SIMILAR_RANKER_VERSION }]);
  });
});

describe("golden retrieval regression gate (dense-only mode)", () => {
  let t: TestDb;
  let seeded: SeededGoldenCorpus;
  let statements: string[];
  let spyDb: ReturnType<typeof drizzle>;

  beforeAll(async () => {
    t = await createDenseOnlyTestDb();
    seeded = await seedGoldenCorpus(t);
    statements = [];
    spyDb = drizzle(t.pool, {
      logger: {
        logQuery(query) {
          statements.push(query);
        },
      },
    });
  });
  afterAll(async () => {
    await t.drop();
  });

  it("evaluates the same golden cases dense-only within baseline tolerance, never issuing `@@@`", async () => {
    resetBm25CapabilityCache();
    const current = await evaluateGoldenCases(spyDb, seeded, MATCH_RANKER_VERSION_DENSE);
    expect(current.perCase.map((entry) => entry.caseId)).toEqual(
      baseline.denseOnly.perCase.map((entry) => entry.caseId),
    );
    const assessment = assessGoldenRegression(baseline.denseOnly, current);
    expect(assessment.ok, explain(assessment)).toBe(true);
    // Compared against the DENSE baseline (distinct ranker version, own ledger).
    expect(baseline.denseOnly.rankerVersion).toBe(MATCH_RANKER_VERSION_DENSE);
    const stamped = await t.db
      .selectDistinct({ rankerVersion: impressions.rankerVersion })
      .from(impressions);
    expect(stamped).toEqual([{ rankerVersion: MATCH_RANKER_VERSION_DENSE }]);
    // Capability-absent: not one BM25 statement across the whole evaluation.
    expect(statements.length).toBeGreaterThan(0);
    for (const statement of statements) {
      expect(statement).not.toContain("@@@");
    }
  });

  it("evaluates the same person->persons cases against the SAME similar ledger (dense-only identity), never issuing `@@@`", async () => {
    const before = statements.length;
    const current = await evaluateSimilarGoldenCases(spyDb, seeded);
    expect(current.perCase.map((entry) => entry.caseId)).toEqual(
      baseline.similar.perCase.map((entry) => entry.caseId),
    );
    const assessment = assessGoldenRegression(baseline.similar, current);
    expect(assessment.ok, explain(assessment)).toBe(true);
    const stamped = await t.db
      .selectDistinct({ rankerVersion: impressions.rankerVersion })
      .from(impressions)
      .where(eq(impressions.surface, "candidate-similar"));
    expect(stamped).toEqual([{ rankerVersion: CANDIDATE_SIMILAR_RANKER_VERSION }]);
    // The similarity lane issued statements of its own — none of them BM25.
    expect(statements.length).toBeGreaterThan(before);
    for (const statement of statements.slice(before)) {
      expect(statement).not.toContain("@@@");
    }
  });
});
