import { describe, expect, it } from "vitest";
import { fuseRankings } from "./rrf";

describe("fuseRankings order", () => {
  it("returns an empty list for no rankings", () => {
    expect(fuseRankings([]).map((r) => r.id)).toEqual([]);
  });

  it("preserves a single ranking's order", () => {
    expect(fuseRankings([["a", "b", "c"]]).map((r) => r.id)).toEqual(["a", "b", "c"]);
  });

  it("rewards ids ranked well by both retrievers", () => {
    // 'b' is mid in each list but appears in both; 'a' and 'x' lead only one.
    const dense = ["a", "b", "c"];
    const sparse = ["x", "b", "y"];
    expect(fuseRankings([dense, sparse]).map((r) => r.id)[0]).toBe("b");
  });

  it("surfaces a sparse-only exact match that dense missed", () => {
    const dense = ["a", "c", "d"]; // semantic search misses the keyword hit
    const sparse = ["b"]; // BM25 nails "Python 3 year"
    expect(fuseRankings([dense, sparse]).map((r) => r.id)).toContain("b");
  });
});

describe("fuseRankings", () => {
  it("scores a top-of-both id above a top-of-one id", () => {
    const fused = fuseRankings([
      ["a", "b"],
      ["a", "c"],
    ]);
    const score = (id: string) => fused.find((r) => r.id === id)?.score ?? 0;
    expect(score("a")).toBeGreaterThan(score("b"));
    expect(score("a")).toBeGreaterThan(score("c"));
  });

  it("uses k to dampen rank weighting", () => {
    const ranking = [["a", "b"]];
    const small = fuseRankings(ranking, { k: 1 });
    const large = fuseRankings(ranking, { k: 1000 });
    // Larger k flattens the gap between rank 1 and rank 2.
    const gap = (f: typeof small) => (f[0]?.score ?? 0) - (f[1]?.score ?? 0);
    expect(gap(small)).toBeGreaterThan(gap(large));
  });
});
