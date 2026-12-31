import { describe, expect, it } from "vitest";
import { applyReranker, identityReranker, type Reranker } from "./rerank";

const hits = [
  { id: "a", text: "alpha" },
  { id: "b", text: "bravo" },
  { id: "c", text: "charlie" },
];

describe("identityReranker", () => {
  it("preserves order with descending scores", async () => {
    const result = await identityReranker.rerank("q", [
      { id: "a", text: "alpha" },
      { id: "b", text: "bravo" },
    ]);
    expect(result.map((r) => r.id)).toEqual(["a", "b"]);
    expect(result[0]!.score).toBeGreaterThan(result[1]!.score);
  });

  it("truncates to topN", async () => {
    const result = await identityReranker.rerank("q", hits, 2);
    expect(result.map((r) => r.id)).toEqual(["a", "b"]);
  });
});

describe("applyReranker", () => {
  it("is a pass-through with the identity reranker", async () => {
    expect(await applyReranker(identityReranker, "q", hits)).toEqual(hits);
  });

  it("reorders hits to match the reranker", async () => {
    const reverse: Reranker = {
      rerank: (_q, candidates) =>
        Promise.resolve(
          [...candidates].reverse().map((candidate, index) => ({
            id: candidate.id,
            score: 1 / (index + 1),
          })),
        ),
    };
    const result = await applyReranker(reverse, "q", hits);
    expect(result.map((h) => h.id)).toEqual(["c", "b", "a"]);
  });

  it("drops hits the reranker omits and ignores unknown ids", async () => {
    const partial: Reranker = {
      rerank: () =>
        Promise.resolve([
          { id: "c", score: 9 },
          { id: "ghost", score: 8 },
        ]),
    };
    const result = await applyReranker(partial, "q", hits);
    expect(result).toEqual([{ id: "c", text: "charlie" }]);
  });
});
