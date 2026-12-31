import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { APICallError, RetryError } from "ai";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DegradedEmbeddingResponseError,
  EMBEDDING_FAILURE_CAUSE_PATTERN,
  EmbeddingUnavailableError,
  embedTexts,
} from "../../embed";
import { type EmbedTexts, ReindexEmbeddingUnavailableError } from "../../reindex";
import { QueryEmbeddingUnavailableError } from "../../search-shared";
import type { GoldenModeResult } from "./regression";
import { buildGoldenLiveResults, goldenLiveResultsSchema, renderLiveSummary } from "./live-results";
import {
  LIVE_LANE_EMBEDDING_FAILURE,
  liveLaneFailure,
  resolveLiveEmbedder,
  runGoldenLive,
} from "./live-run";
import { retrievedItemRefs } from "./run";

const stubEmbed: EmbedTexts = async (texts) => texts.map(() => [1]);

function modeResult(rankerVersion: string): GoldenModeResult {
  return {
    rankerVersion,
    perCase: [
      { caseId: "a", hitRate: 1, precision: 0.5, recall: 1, reciprocalRank: 1, ndcg: 0.9876543 },
      { caseId: "b", hitRate: 0, precision: 0, recall: 0, reciprocalRank: 0, ndcg: 0 },
    ],
  };
}

describe("resolveLiveEmbedder (fail-loud key gate)", () => {
  it("throws without OPENAI_API_KEY — never a fallback embedder", () => {
    expect(() => resolveLiveEmbedder({})).toThrow(/OPENAI_API_KEY.*real embedding model/s);
  });

  it("returns the injected test seam without needing a key", () => {
    expect(resolveLiveEmbedder({}, stubEmbed)).toBe(stubEmbed);
  });

  it("returns the real embedTexts when the key is set", () => {
    expect(resolveLiveEmbedder({ OPENAI_API_KEY: "sk-test" })).toBe(embedTexts);
  });
});

describe("runGoldenLive (fail-loud before scoring)", () => {
  it("rejects on a missing OPENAI_API_KEY before any database work", async () => {
    await expect(runGoldenLive({ outPath: "/dev/null", env: {} })).rejects.toThrow(
      /OPENAI_API_KEY.*real embedding model/s,
    );
  });
});

/**
 * One marker per field of the SDK's error that a job log has shown: the
 * provider's wording, the request URL, the text that was sent, a response
 * header, the response body and the parsed body. No provider is called — the
 * errors are built by hand in the SDK's own shape.
 */
const MARKERS = {
  wording: "MARK-WORDING-4d1c",
  url: "MARK-URL-9e27",
  sent: "MARK-SENT-b630",
  header: "MARK-HEADER-51fa",
  body: "MARK-BODY-c08d",
  data: "MARK-DATA-7a92",
} as const;
const MARKER_VALUES = Object.values(MARKERS);

function markedProviderError(statusCode: number | undefined, code?: unknown): APICallError {
  return new APICallError({
    message: `Incorrect key provided: ${MARKERS.wording}`,
    url: `https://provider.invalid/v1/embeddings?trace=${MARKERS.url}`,
    requestBodyValues: { input: [MARKERS.sent] },
    statusCode,
    responseHeaders: { "x-request-id": MARKERS.header },
    responseBody: JSON.stringify({ error: { message: MARKERS.body } }),
    isRetryable: false,
    data: { error: { message: MARKERS.data, code } },
  });
}

/** Everything a reporter could print of a value: every field, at any depth, hidden ones included. */
function everythingPrintable(value: unknown): string {
  const stack = value instanceof Error ? (value.stack ?? "") : "";
  return `${inspect(value, { depth: null, showHidden: true, getters: true })}\n${stack}`;
}

function markersIn(text: string): string[] {
  return MARKER_VALUES.filter((marker) => text.includes(marker));
}

function expectNamedFailure(result: unknown, cause: string): asserts result is Error {
  expect(result).toBeInstanceOf(Error);
  const failure = result as Error;
  expect(failure.message).toBe(`${LIVE_LANE_EMBEDDING_FAILURE} (${cause})`);
  expect(Object.getPrototypeOf(failure)).toBe(Error.prototype);
  expect(failure.cause).toBeUndefined();
  expect("cause" in failure).toBe(false);
  expect(Object.getOwnPropertyNames(failure).sort()).toEqual(["message", "stack"]);
  expect(Object.getOwnPropertySymbols(failure)).toEqual([]);
  expect(markersIn(everythingPrintable(failure))).toEqual([]);
}

describe("liveLaneFailure (what the live lane throws)", () => {
  it("the hand-built provider error really carries all six markers", () => {
    // The control for every "no marker" assertion below: printed as it is,
    // the SDK's error shows each of them.
    const printed = everythingPrintable(
      new ReindexEmbeddingUnavailableError(markedProviderError(401, "invalid_api_key")),
    );
    expect(markersIn(printed)).toEqual(MARKER_VALUES);
  });

  it("names a wrapped 401 by the fixed sentence and its cause word, and carries nothing else", () => {
    const thrown = new ReindexEmbeddingUnavailableError(
      markedProviderError(401, "invalid_api_key"),
    );
    const result = liveLaneFailure(thrown);
    expect(result).not.toBe(thrown);
    expectNamedFailure(result, "provider_401_invalid_api_key");
    expect((result as Error).message).toBe(
      "live golden lane: embedding failed (provider_401_invalid_api_key)",
    );
  });

  it("reads a failure that used up its retries by its last attempt", () => {
    const retries = new RetryError({
      message: `Failed after 3 attempts. Last error: ${MARKERS.wording}`,
      reason: "maxRetriesExceeded",
      errors: [markedProviderError(500), markedProviderError(429, "rate_limit_exceeded")],
    });
    expect(markersIn(everythingPrintable(retries))).toEqual(MARKER_VALUES);
    expectNamedFailure(
      liveLaneFailure(new ReindexEmbeddingUnavailableError(retries)),
      "provider_429_rate_limit_exceeded",
    );
    expectNamedFailure(liveLaneFailure(retries), "provider_429_rate_limit_exceeded");
  });

  it("replaces a provider error that nothing wrapped", () => {
    const thrown = markedProviderError(403);
    const result = liveLaneFailure(thrown);
    expect(result).not.toBe(thrown);
    expectNamedFailure(result, "provider_403");
  });

  it("finds an embedding failure under a cause chain and an aggregate", () => {
    const deep = new Error("seeding failed", {
      cause: new AggregateError([
        new Error("unrelated"),
        new QueryEmbeddingUnavailableError(markedProviderError(undefined)),
      ]),
    });
    expectNamedFailure(liveLaneFailure(deep), "provider_unreachable");
  });

  it("finds one behind a long chain and behind a wide aggregate", () => {
    const wrapped = () =>
      new ReindexEmbeddingUnavailableError(markedProviderError(401, "invalid_api_key"));
    const chain = Array.from({ length: 40 }).reduce<unknown>(
      (inner) => new Error("link", { cause: inner }),
      wrapped(),
    );
    expectNamedFailure(liveLaneFailure(chain), "provider_401_invalid_api_key");
    const wide = new AggregateError([
      ...Array.from({ length: 40 }, () => new Error("unrelated")),
      ...Array.from({ length: 200 }, () => "a thrown string"),
      wrapped(),
    ]);
    expectNamedFailure(liveLaneFailure(wide), "provider_401_invalid_api_key");
  });

  it("reads the outermost failure that is not a wrapper", () => {
    const thrown = new ReindexEmbeddingUnavailableError(
      new QueryEmbeddingUnavailableError(
        new DegradedEmbeddingResponseError(MARKERS.wording, {
          cause: markedProviderError(401, "invalid_api_key"),
        }),
      ),
    );
    expectNamedFailure(liveLaneFailure(thrown), "degraded_response");
  });

  it("names the keyless refusal and an unusable answer", () => {
    expectNamedFailure(
      liveLaneFailure(new ReindexEmbeddingUnavailableError(new EmbeddingUnavailableError())),
      "key_missing",
    );
    expectNamedFailure(
      liveLaneFailure(new DegradedEmbeddingResponseError(MARKERS.wording)),
      "degraded_response",
    );
  });

  it("reads `unknown` when a wrapper holds nothing it can name", () => {
    expectNamedFailure(
      liveLaneFailure(new ReindexEmbeddingUnavailableError(new Error(MARKERS.wording))),
      "unknown",
    );
    expectNamedFailure(
      liveLaneFailure(new QueryEmbeddingUnavailableError(MARKERS.wording)),
      "unknown",
    );
  });

  it("returns the very same value when nothing in it is an embedding failure", () => {
    const plain = new Error("case case-1: the engine returned no proposals");
    const chained = new Error("connect ECONNREFUSED", { cause: new Error("db down") });
    const aggregate = new AggregateError([new Error("a"), new Error("b")], "both failed");
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    const longChain = Array.from({ length: 300 }).reduce<Error>(
      (inner) => new Error("link", { cause: inner }),
      new Error("innermost"),
    );
    for (const value of [
      plain,
      chained,
      aggregate,
      cyclic,
      longChain,
      "a thrown string",
      undefined,
      null,
      0,
      { cause: "text" },
    ]) {
      expect(liveLaneFailure(value)).toBe(value);
    }
  });

  it("never throws: a value that throws when read is reported as `unknown`", () => {
    const refuses = (): never => {
      throw new Error(MARKERS.wording);
    };
    const hostile: unknown[] = [
      new Proxy({}, { getPrototypeOf: refuses }),
      new Proxy({}, { has: refuses }),
      Object.defineProperty({}, "cause", { get: refuses, enumerable: true }),
      Object.defineProperty(new Error("outer"), "cause", { get: refuses }),
      { errors: new Proxy([], { get: refuses }) },
    ];
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    hostile.push(revoked.proxy);
    for (const value of hostile) {
      expectNamedFailure(liveLaneFailure(value), "unknown");
    }
  });

  const statusArbitrary = fc.oneof(
    fc.integer({ min: -1, max: 700 }),
    fc.constantFrom(undefined, 200, 401, 429, 500, Number.NaN, 401.5),
  );
  const codeArbitrary = fc.oneof(
    fc.constantFrom("invalid_api_key", "insufficient_quota", "rate_limit_exceeded"),
    fc.constant(MARKERS.data),
    fc.anything(),
  );
  const wrapArbitrary = fc.constantFrom<(inner: unknown) => unknown>(
    (inner) => inner,
    (inner) => new ReindexEmbeddingUnavailableError(inner),
    (inner) => new QueryEmbeddingUnavailableError(inner),
    (inner) => new Error("outer", { cause: inner }),
    (inner) =>
      new RetryError({ message: "retries", reason: "maxRetriesExceeded", errors: [inner] }),
    (inner) => new AggregateError([new Error("first"), inner]),
  );

  it("whatever provider error it is handed, the word is one of the closed vocabulary", () => {
    fc.assert(
      fc.property(
        statusArbitrary,
        codeArbitrary,
        fc.array(wrapArbitrary, { maxLength: 3 }),
        (status, code, wraps) => {
          const thrown = wraps.reduce<unknown>(
            (inner, wrap) => wrap(inner),
            markedProviderError(status, code),
          );
          const result = liveLaneFailure(thrown);
          expect(result).toBeInstanceOf(Error);
          const failure = result as Error;
          expect(failure.message.startsWith(`${LIVE_LANE_EMBEDDING_FAILURE} (`)).toBe(true);
          expect(failure.message.endsWith(")")).toBe(true);
          const word = failure.message.slice(LIVE_LANE_EMBEDDING_FAILURE.length + 2, -1);
          expect(word).toMatch(EMBEDDING_FAILURE_CAUSE_PATTERN);
          expect(Object.getOwnPropertyNames(failure).sort()).toEqual(["message", "stack"]);
          expect(markersIn(everythingPrintable(failure))).toEqual([]);
        },
      ),
    );
  });

  it("an arbitrary value comes back untouched or as a named failure", () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        const result = liveLaneFailure(value);
        if (Object.is(result, value)) return;
        expect(result).toBeInstanceOf(Error);
        const word = (result as Error).message.slice(LIVE_LANE_EMBEDDING_FAILURE.length + 2, -1);
        expect(word).toMatch(EMBEDDING_FAILURE_CAUSE_PATTERN);
      }),
    );
  });
});

describe("retrievedItemRefs (wiring-fault guards)", () => {
  it("fails on an empty response when the live lane requires results", () => {
    expect(() => retrievedItemRefs([], "case-1", { requireResults: true })).toThrow(
      /case case-1.*no proposals/s,
    );
  });

  it("keeps the deterministic gate's posture: an empty list scores, it does not throw", () => {
    expect(retrievedItemRefs([], "case-1")).toEqual([]);
  });

  it("fails on a proposal without itemRef in either posture", () => {
    expect(() => retrievedItemRefs([{ itemRef: undefined }], "case-2")).toThrow(
      /case case-2.*without itemRef/s,
    );
    expect(() =>
      retrievedItemRefs([{ itemRef: "x" }, {}], "case-2", { requireResults: true }),
    ).toThrow(/case case-2.*without itemRef/s);
  });

  it("returns the refs in rank order", () => {
    expect(
      retrievedItemRefs([{ itemRef: "x" }, { itemRef: "y" }], "case-3", { requireResults: true }),
    ).toEqual(["x", "y"]);
  });
});

describe("buildGoldenLiveResults (ledger entry)", () => {
  it("assembles a schema-valid entry with per-mode aggregates and rounded metrics", () => {
    const results = buildGoldenLiveResults({
      hybrid: modeResult("match:content-rrf:1"),
      denseOnly: modeResult("match:content-rrf-dense:1"),
      embeddingModel: "text-embedding-3-large",
      generatedAt: "2026-07-11T00:00:00.000Z",
      commit: "abc1234",
    });
    expect(goldenLiveResultsSchema.parse(results)).toEqual(results);
    expect(results.embeddingModel).toBe("text-embedding-3-large");
    expect(results.commit).toBe("abc1234");
    expect(results.modes.hybrid.rankerVersion).toBe("match:content-rrf:1");
    expect(results.modes.denseOnly.rankerVersion).toBe("match:content-rrf-dense:1");
    // Rounded to the shared 6-decimal ledger precision.
    expect(results.modes.hybrid.perCase[0]?.ndcg).toBe(0.987654);
    // Aggregate = mean over the per-case metrics.
    expect(results.aggregate.hybrid.hitRate).toBeCloseTo(0.5, 10);
    expect(results.aggregate.hybrid.ndcg).toBeCloseTo(0.493827, 6);
  });

  it("omits commit outside CI and still parses", () => {
    const results = buildGoldenLiveResults({
      hybrid: modeResult("h"),
      denseOnly: modeResult("d"),
      embeddingModel: "m",
      generatedAt: "2026-07-11T00:00:00.000Z",
    });
    expect(results.commit).toBeUndefined();
    expect(goldenLiveResultsSchema.parse(results)).toEqual(results);
  });
});

describe("renderLiveSummary", () => {
  it("renders one table row per mode with the effective model", () => {
    const summary = renderLiveSummary(
      buildGoldenLiveResults({
        hybrid: modeResult("match:content-rrf:1"),
        denseOnly: modeResult("match:content-rrf-dense:1"),
        embeddingModel: "text-embedding-3-large",
        generatedAt: "2026-07-11T00:00:00.000Z",
      }),
    );
    expect(summary).toContain("`text-embedding-3-large`");
    expect(summary).toContain("| hybrid | `match:content-rrf:1` |");
    expect(summary).toContain("| denseOnly | `match:content-rrf-dense:1` |");
    expect(summary).toContain("record-only");
  });
});

describe("record-only lane independence", () => {
  it("the runner keeps the requireResults wiring — a zero-proposal case must fail, never score 0", () => {
    // Source-level pin (same technique as the independence check below): the
    // option is only observable against a real DB where forcing an empty
    // response is impractical, and dropping it would silently regress the
    // record-zero posture while every test stays green.
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(join(here, "live-run.ts"), "utf8");
    const wirings = source.match(/requireResults: true/g) ?? [];
    expect(wirings.length, "both evaluateGoldenCases calls must require results").toBe(2);
  });

  it("the live lane never references the deterministic baseline or its gate", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const file of ["live-run.ts", "live-run.entry.ts", "live-results.ts"]) {
      const source = readFileSync(join(here, file), "utf8");
      expect(source, `${file} must stay independent of the PR-gate ledger`).not.toContain(
        "baseline.json",
      );
      expect(source, `${file} must not judge live results with the PR gate`).not.toContain(
        "assessGoldenRegression",
      );
      expect(source, `${file} must not compare live results to the synthetic ledger`).not.toContain(
        "compareNdcg",
      );
    }
  });
});
