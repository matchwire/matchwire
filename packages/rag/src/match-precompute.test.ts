import {
  MATCH_RANKING_SECTIONS_MAX,
  MATCH_RANKING_SNIPPET_MAX_LENGTH,
  matchRankingRowInputSchema,
} from "@matchwire/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  MATCH_RANKER_VERSION,
  MATCH_RANKER_VERSION_DENSE,
  type MatchRetriever,
  type MatchSectionEvidence,
  normalizeMatchScore,
} from "./match";
import {
  buildForwardRankingRows,
  type ForwardRankingInput,
  MATCH_PRECOMPUTE_DEPTH,
  MATCH_PRECOMPUTE_POOL,
  MATCH_PRECOMPUTE_RANKER_VERSION,
  MATCH_PRECOMPUTE_RANKER_VERSION_DENSE,
  truncateSnippet,
} from "./match-precompute";
import type { FusedResult } from "./rrf";

/**
 * `buildForwardRankingRows` is the pure projection from fused retrieval
 * material to stored `match_rankings` rows; everything here runs without a
 * database. The integration suite proves the same rows through the real
 * retrieve and the real writer.
 */

/** A deterministic v4-shaped uuid for index `i` (the writer parses `counterpartId` as a uuid). */
function uuidAt(i: number): string {
  const hex = i.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${hex}`;
}

/** `n` fused counterparts, strictly descending score so the order is unambiguous. */
function fusedOf(n: number): FusedResult[] {
  return Array.from({ length: n }, (_, i) => ({ id: uuidAt(i), score: (n - i) / 1000 }));
}

function evidenceFor(
  ids: readonly string[],
  sectionCount = 2,
): Map<string, MatchSectionEvidence[]> {
  return new Map(
    ids.map((id) => [
      id,
      Array.from({ length: sectionCount }, (_, s) => ({
        section: `section-${s}`,
        snippet: `snippet ${s} of ${id}`,
        weight: 1 / (s + 1),
      })),
    ]),
  );
}

function inputOf(
  fused: readonly FusedResult[],
  overrides: Partial<ForwardRankingInput> = {},
): ForwardRankingInput {
  const ids = fused.map((entry) => entry.id);
  return {
    ownerType: "person",
    fused,
    rankingCount: 4,
    retrievers: ["dense", "bm25"],
    evidence: evidenceFor(ids),
    existing: new Set(ids),
    ownerVersion: 3,
    counterpartVersions: new Map(),
    computedAt: new Date("2026-08-23T00:00:00Z"),
    ...overrides,
  };
}

describe("precompute constants", () => {
  it("pins depth and pool, and the fan-out IS the depth (one fact, aliased)", () => {
    expect(MATCH_PRECOMPUTE_DEPTH).toBe(100);
    expect(MATCH_PRECOMPUTE_POOL).toBe(100);
  });

  it("the row ranker ids ARE the serving engine's ids — one fact, aliased, at :2", () => {
    // What a stored row carries and what the impression logged when it is
    // shown carries are the same base id by construction (the serve reads
    // these rows): an alias, so no second literal can drift.
    expect(MATCH_PRECOMPUTE_RANKER_VERSION).toBe(MATCH_RANKER_VERSION);
    expect(MATCH_PRECOMPUTE_RANKER_VERSION_DENSE).toBe(MATCH_RANKER_VERSION_DENSE);
  });
});

describe("buildForwardRankingRows — depth and drops", () => {
  it("keeps the top DEPTH of a longer fused list, ranks 0..99 in fused order", () => {
    const rows = buildForwardRankingRows(inputOf(fusedOf(150)));
    expect(rows).toHaveLength(MATCH_PRECOMPUTE_DEPTH);
    expect(rows.map((row) => row.rank)).toEqual(Array.from({ length: 100 }, (_, i) => i));
    expect(rows.map((row) => row.counterpartId)).toEqual(
      Array.from({ length: 100 }, (_, i) => uuidAt(i)),
    );
    // Monotone: the fused order IS the score order.
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i - 1]?.fusedScore ?? 0).toBeGreaterThan(rows[i]?.fusedScore ?? 0);
      expect(rows[i - 1]?.forwardScore ?? 0).toBeGreaterThanOrEqual(rows[i]?.forwardScore ?? 0);
    }
  });

  it("drops counterparts absent from the existing set WITHOUT backfill, re-numbering ranks gaplessly", () => {
    const fused = fusedOf(150);
    const existing = new Set(fused.map((entry) => entry.id));
    // Two counterparts inside the top 100 no longer exist as rows.
    existing.delete(uuidAt(7));
    existing.delete(uuidAt(42));
    const rows = buildForwardRankingRows(inputOf(fused, { existing }));
    expect(rows).toHaveLength(98);
    expect(rows.map((row) => row.rank)).toEqual(Array.from({ length: 98 }, (_, i) => i));
    const ids = rows.map((row) => row.counterpartId);
    expect(ids).not.toContain(uuidAt(7));
    expect(ids).not.toContain(uuidAt(42));
    // No backfill: the 101st fused counterpart does not move up into the table.
    expect(ids).not.toContain(uuidAt(100));
    // Fused order preserved across the gaps.
    expect(ids[7]).toBe(uuidAt(8));
    expect(ids[41]).toBe(uuidAt(43));
  });

  it("a counterpart dropped from the existing set past the depth changes nothing", () => {
    const fused = fusedOf(150);
    const existing = new Set(fused.map((entry) => entry.id));
    existing.delete(uuidAt(120));
    expect(buildForwardRankingRows(inputOf(fused, { existing }))).toEqual(
      buildForwardRankingRows(inputOf(fused)),
    );
  });

  it("an empty fused list or an empty existing set yields no rows", () => {
    expect(buildForwardRankingRows(inputOf([]))).toEqual([]);
    expect(buildForwardRankingRows(inputOf(fusedOf(5), { existing: new Set() }))).toEqual([]);
  });

  it("a fused counterpart without evidence is a broken retrieval — it throws, never a sectionless row", () => {
    const fused = fusedOf(3);
    const evidence = evidenceFor(fused.map((entry) => entry.id));
    evidence.delete(uuidAt(1));
    expect(() => buildForwardRankingRows(inputOf(fused, { evidence }))).toThrow(RangeError);
  });
});

describe("buildForwardRankingRows — row shape", () => {
  it("is deterministic: the same input twice gives equal rows, and every row passes the writer's schema", () => {
    const input = inputOf(fusedOf(30));
    const first = buildForwardRankingRows(input);
    const second = buildForwardRankingRows(input);
    expect(second).toEqual(first);
    for (const row of first) expect(matchRankingRowInputSchema.parse(row)).toEqual(row);
  });

  it("carries the fused score, the normalized forward score in (0,1], the ranking count and the retrievers", () => {
    const fused = fusedOf(3);
    const [row] = buildForwardRankingRows(inputOf(fused, { rankingCount: 4 }));
    expect(row?.fusedScore).toBe(fused[0]?.score);
    expect(row?.forwardScore).toBe(normalizeMatchScore(fused[0]?.score ?? 0, 4));
    expect(row?.rankingCount).toBe(4);
    expect(row?.retrievers).toEqual(["dense", "bm25"]);
    expect(row?.computedAt).toEqual(new Date("2026-08-23T00:00:00Z"));
  });

  it("stamps the hybrid ranker id when bm25 ran and the dense id when only dense ran", () => {
    const fused = fusedOf(2);
    const hybrid = buildForwardRankingRows(inputOf(fused, { retrievers: ["dense", "bm25"] }));
    const dense = buildForwardRankingRows(inputOf(fused, { retrievers: ["dense"] }));
    expect(hybrid.map((row) => row.rankerVersion)).toEqual([
      MATCH_PRECOMPUTE_RANKER_VERSION,
      MATCH_PRECOMPUTE_RANKER_VERSION,
    ]);
    expect(dense.map((row) => row.rankerVersion)).toEqual([
      MATCH_PRECOMPUTE_RANKER_VERSION_DENSE,
      MATCH_PRECOMPUTE_RANKER_VERSION_DENSE,
    ]);
    expect(dense[0]?.retrievers).toEqual(["dense"]);
  });

  it("pins versions per owner type: a person's table carries the owner's profile version and each job's version; a job's table the mirror", () => {
    const fused = fusedOf(3);
    const counterpartVersions = new Map([
      [uuidAt(0), 7],
      [uuidAt(2), 1],
    ]);
    const person = buildForwardRankingRows(
      inputOf(fused, { ownerType: "person", ownerVersion: 3, counterpartVersions }),
    );
    expect(person.map((row) => [row.profileVersion, row.jobVersion])).toEqual([
      [3, 7],
      [3, null],
      [3, 1],
    ]);
    const job = buildForwardRankingRows(
      inputOf(fused, { ownerType: "job", ownerVersion: 5, counterpartVersions }),
    );
    expect(job.map((row) => [row.profileVersion, row.jobVersion])).toEqual([
      [7, 5],
      [null, 5],
      [1, 5],
    ]);
    // An owner without a version row pins null on every row.
    const unversioned = buildForwardRankingRows(
      inputOf(fused, { ownerType: "person", ownerVersion: null, counterpartVersions }),
    );
    expect(unversioned.map((row) => row.profileVersion)).toEqual([null, null, null]);
  });
});

function expectFittingPairKeptWhole(astral: "😀") {
  const fits = `${"a".repeat(158)}${astral}tail`;
  expect(truncateSnippet(fits)).toBe(`${"a".repeat(158)}${astral}`);
  expect(truncateSnippet(fits).length).toBe(160);
}

describe("buildForwardRankingRows — evidence shape", () => {
  it("keeps the strongest five of seven sections, in the evidence's (weight desc) order", () => {
    const fused = fusedOf(1);
    const id = uuidAt(0);
    const evidence = new Map([[id, evidenceFor([id], 7).get(id) ?? []]]);
    const [row] = buildForwardRankingRows(inputOf(fused, { evidence }));
    expect(row?.sections).toHaveLength(MATCH_RANKING_SECTIONS_MAX);
    expect(row?.sections.map((section) => section.section)).toEqual([
      "section-0",
      "section-1",
      "section-2",
      "section-3",
      "section-4",
    ]);
    expect(row?.sections.map((section) => section.weight)).toEqual([1, 1 / 2, 1 / 3, 1 / 4, 1 / 5]);
    expect(row?.sections[0]?.snippet).toBe(`snippet 0 of ${id}`);
  });

  it("cuts a 200-character snippet to 160 UTF-16 code units, no ellipsis", () => {
    const fused = fusedOf(1);
    const id = uuidAt(0);
    const long = "x".repeat(200);
    const evidence = new Map([[id, [{ section: "summary", snippet: long, weight: 0.5 }]]]);
    const [row] = buildForwardRankingRows(inputOf(fused, { evidence }));
    expect(row?.sections[0]?.snippet).toBe("x".repeat(MATCH_RANKING_SNIPPET_MAX_LENGTH));
    expect(row?.sections[0]?.snippet.length).toBe(160);
  });

  it("never splits a surrogate pair at the cut: 159 chars + an astral character keeps 159", () => {
    const astral = "😀"; // two UTF-16 code units
    const text = `${"a".repeat(159)}${astral}tail`;
    expect(truncateSnippet(text)).toBe("a".repeat(159));
    expect(truncateSnippet(text).length).toBe(159);
    // A pair that fits whole is kept whole.
    expectFittingPairKeptWhole(astral);
    // At or under the bound, untouched.
    expect(truncateSnippet("short")).toBe("short");
    expect(truncateSnippet("b".repeat(160))).toBe("b".repeat(160));
  });

  it("property: for any fused/evidence input every row passes the writer's schema, ranks are a permutation, scores in (0,1], ≤5 sections, snippets ≤160", () => {
    const sectionArb = fc.record({
      section: fc.stringMatching(/^[a-z]{1,12}$/),
      snippet: fc.string({ minLength: 1, maxLength: 400, unit: "grapheme" }),
      weight: fc.double({ min: 1e-6, max: 10, noNaN: true }),
    });
    const inputArb = fc
      .record({
        n: fc.integer({ min: 0, max: 130 }),
        rankingCount: fc.integer({ min: 1, max: 12 }),
        retrievers: fc.constantFrom<MatchRetriever[]>(["dense"], ["dense", "bm25"]),
        // Up to just above 12/61, the highest score that twelve rankings (the
        // largest `rankingCount` here) can give one id.
        scores: fc.array(fc.double({ min: 1e-6, max: 0.2, noNaN: true }), {
          minLength: 130,
          maxLength: 130,
        }),
        evidence: fc.array(fc.array(sectionArb, { minLength: 1, maxLength: 9 }), {
          minLength: 130,
          maxLength: 130,
        }),
        existingMask: fc.array(fc.boolean(), { minLength: 130, maxLength: 130 }),
        ownerVersion: fc.option(fc.integer({ min: 1, max: 50 }), { nil: null }),
      })
      .map(({ n, rankingCount, retrievers, scores, evidence, existingMask, ownerVersion }) => {
        const ids = Array.from({ length: n }, (_, i) => uuidAt(i));
        const fused = ids
          .map((id, i) => ({ id, score: scores[i] ?? 0.01 }))
          .sort((a, b) => b.score - a.score);
        return {
          ownerType: "person" as const,
          fused,
          rankingCount,
          retrievers,
          evidence: new Map(ids.map((id, i) => [id, evidence[i] ?? []])),
          existing: new Set(ids.filter((_, i) => existingMask[i])),
          ownerVersion,
          counterpartVersions: new Map<string, number>(),
          computedAt: new Date("2026-08-23T00:00:00Z"),
        } satisfies ForwardRankingInput;
      });
    fc.assert(
      fc.property(inputArb, (input) => {
        const rows = buildForwardRankingRows(input);
        expect(rows.length).toBeLessThanOrEqual(MATCH_PRECOMPUTE_DEPTH);
        expect(rows.map((row) => row.rank)).toEqual(rows.map((_, i) => i));
        expect(new Set(rows.map((row) => row.counterpartId)).size).toBe(rows.length);
        for (const row of rows) {
          expect(matchRankingRowInputSchema.parse(row)).toEqual(row);
          expect(row.forwardScore).toBeGreaterThan(0);
          expect(row.forwardScore).toBeLessThanOrEqual(1);
          expect(row.sections.length).toBeLessThanOrEqual(MATCH_RANKING_SECTIONS_MAX);
          for (const section of row.sections) {
            expect(section.snippet.length).toBeLessThanOrEqual(MATCH_RANKING_SNIPPET_MAX_LENGTH);
          }
          expect(input.existing.has(row.counterpartId)).toBe(true);
        }
      }),
      { numRuns: 150 },
    );
  });
});
