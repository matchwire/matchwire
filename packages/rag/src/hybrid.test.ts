import { QUERY_EMBEDDING_TIMEOUT_MS } from "@matchwire/db";
import { describe, expect, it, vi } from "vitest";
import { hybridSearch } from "./hybrid";
import type { EmbedTexts } from "./reindex";

// `hybridSearch` asks for the query's embedding before it reads anything, so
// its time limit is tested with a fake embedder and without a database.

describe("hybridSearch — the time limit of its query embedding", () => {
  it("ends its wait at the limit with the embedder's TimeoutError", async () => {
    // An embedder that never answers: it settles only when its signal fires.
    const embed = vi.fn<EmbedTexts>(
      (_texts, options) =>
        new Promise<number[][]>((_resolve, reject) => {
          const signal = options?.abortSignal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );

    const startedAt = performance.now();
    await expect(
      hybridSearch(
        "backend developer",
        { organizationId: "organization" },
        {},
        { embed, queryEmbeddingTimeoutMs: 20 },
      ),
    ).rejects.toMatchObject({ name: "TimeoutError" });

    // The limit handed in ended the wait, not the default one. Half of the
    // default: a timer can fire a moment early, so the default itself is no bound.
    expect(performance.now() - startedAt).toBeLessThan(QUERY_EMBEDDING_TIMEOUT_MS / 2);

    expect(embed).toHaveBeenCalledTimes(1);
    expect(embed.mock.calls[0]?.[0]).toEqual(["backend developer"]);
    expect(embed.mock.calls[0]?.[1]?.abortSignal).toBeInstanceOf(AbortSignal);
  });
});
