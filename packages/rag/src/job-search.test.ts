import { describe, expect, it } from "vitest";
import { EmbeddingUnavailableError } from "./embed";
import { searchJobsForViewer } from "./job-search";
import type { EmbedTexts } from "./reindex";

/** The database double has no method: a refusal moved behind a read fails another way. */
const untouchable = {} as never;
const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

/** An embedder that never answers: it settles only when the signal it was handed fires. */
const silentEmbedder: EmbedTexts = (_texts, options) =>
  new Promise((_resolve, reject) => {
    const signal = options?.abortSignal;
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

describe("input guards", () => {
  it("rejects a non-positive limit before any read or write", async () => {
    await expect(
      searchJobsForViewer(
        untouchable,
        { query: "anything", viewerToken: VIEWER, limit: -1 },
        { embed: async (texts) => texts.map(() => [1]) },
      ),
    ).rejects.toThrow(RangeError);
  });

  it("an embedder returning no vector is a typed unavailability, not an empty result", async () => {
    await expect(
      searchJobsForViewer(
        untouchable,
        { query: "anything", viewerToken: VIEWER },
        { embed: async () => [] },
      ),
    ).rejects.toMatchObject({
      name: "QueryEmbeddingUnavailableError",
      message: "query embedding unavailable (degraded_response) — free-word search cannot run",
    });
  });
});

describe("query embedding failure", () => {
  it("throws the typed QueryEmbeddingUnavailableError and logs nothing", async () => {
    await expect(
      searchJobsForViewer(
        untouchable,
        { query: "anything", viewerToken: VIEWER },
        {
          embed: async () => {
            throw new EmbeddingUnavailableError();
          },
        },
      ),
    ).rejects.toMatchObject({
      name: "QueryEmbeddingUnavailableError",
      message: "query embedding unavailable (key_missing) — free-word search cannot run",
    });
  });

  it("an embedder that stays silent past the limit names timeout and logs nothing", async () => {
    const recorded: unknown[] = [];
    await expect(
      searchJobsForViewer(
        untouchable,
        { query: "anything", viewerToken: VIEWER },
        {
          embed: silentEmbedder,
          queryEmbeddingTimeoutMs: 5,
          recordImpressions: async (_db, _context, rows) => {
            recorded.push(rows);
            return [];
          },
        },
      ),
    ).rejects.toMatchObject({
      name: "QueryEmbeddingUnavailableError",
      message: "query embedding unavailable (timeout) — free-word search cannot run",
    });
    expect(recorded).toHaveLength(0);
  });
});
