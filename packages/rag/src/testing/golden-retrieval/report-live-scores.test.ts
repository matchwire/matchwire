import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { GoldenModeResult } from "./regression";
import { buildGoldenLiveResults } from "./live-results";
import {
  buildLiveIngestionBatch,
  LIVE_SCORE_ENVIRONMENT,
  liveScores,
  reportLiveScores,
} from "./report-live-scores";

// Every temp directory this file makes, removed once its tests are done.
const TEMP_DIRS: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true });
});

function modeResult(rankerVersion: string): GoldenModeResult {
  return {
    rankerVersion,
    perCase: [
      { caseId: "a", hitRate: 1, precision: 0.5, recall: 1, reciprocalRank: 1, ndcg: 0.9 },
      { caseId: "b", hitRate: 0, precision: 0, recall: 0, reciprocalRank: 0, ndcg: 0 },
    ],
  };
}

const results = buildGoldenLiveResults({
  hybrid: modeResult("match:content-rrf:1"),
  denseOnly: modeResult("match:content-rrf-dense:1"),
  embeddingModel: "text-embedding-3-large",
  generatedAt: "2026-07-11T00:00:00.000Z",
  commit: "cafe1234",
});

function writeResultsFile(json: unknown): string {
  const path = join(makeTempDir("golden-live-report-"), "golden-live-results.json");
  writeFileSync(path, JSON.stringify(json));
  return path;
}

const credentials = { LANGFUSE_PUBLIC_KEY: "pk", LANGFUSE_SECRET_KEY: "sk" };

function okResponse(body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status: 207 });
}

describe("liveScores", () => {
  it("maps both modes' aggregates to golden-live.<mode>.<metric> names", () => {
    const scores = liveScores(results);
    expect(scores).toHaveLength(10);
    const names = scores.map((score) => score.name);
    expect(names).toContain("golden-live.hybrid.ndcg");
    expect(names).toContain("golden-live.hybrid.hit_rate");
    expect(names).toContain("golden-live.dense_only.ndcg");
    expect(names).toContain("golden-live.dense_only.reciprocal_rank");
    expect(scores.find((score) => score.name === "golden-live.hybrid.hit_rate")?.value).toBe(0.5);
  });

  it("throws on a shape mismatch (fail-loud, never partial scores)", () => {
    expect(() => liveScores({ nope: true })).toThrow();
  });
});

describe("buildLiveIngestionBatch", () => {
  it("emits exactly one score-create event per score, each carrying the run's metadata", () => {
    const scores = liveScores(results);
    const { batch } = buildLiveIngestionBatch(scores, {
      traceId: "trace-1",
      timestamp: "2026-07-11T00:00:00.000Z",
      embeddingModel: "text-embedding-3-large",
      commit: "cafe1234",
      runUrl: "https://example.test/run/1",
    });
    expect(batch).toHaveLength(scores.length);
    expect(new Set(batch.map((event) => event.type))).toEqual(new Set(["score-create"]));
    for (const event of batch) {
      expect(event.body).toMatchObject({
        traceId: "trace-1",
        dataType: "NUMERIC",
        environment: LIVE_SCORE_ENVIRONMENT,
        comment: "https://example.test/run/1",
        metadata: {
          embeddingModel: "text-embedding-3-large",
          commit: "cafe1234",
          runUrl: "https://example.test/run/1",
        },
      });
    }
  });

  it("keeps the embedding model and drops the comment, commit and runUrl when they are unknown", () => {
    const { batch } = buildLiveIngestionBatch(liveScores(results), {
      traceId: "trace-1",
      timestamp: "2026-07-11T00:00:00.000Z",
      embeddingModel: "text-embedding-3-large",
    });
    for (const event of batch) {
      expect(event.body).not.toHaveProperty("comment");
      expect(event.body.metadata).toEqual({ embeddingModel: "text-embedding-3-large" });
    }
  });
});

/**
 * Mimics the ingestion endpoint in Langfuse's v4 write mode: scores land,
 * every other event type is rejected per event, and the HTTP status stays 207.
 */
const v4IngestionFetch = () =>
  vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const { batch } = JSON.parse(String(init?.body)) as { batch: { id: string; type: string }[] };
    const successes = batch
      .filter((event) => event.type === "score-create")
      .map((event) => ({ id: event.id, status: 201 }));
    const errors = batch
      .filter((event) => event.type !== "score-create")
      .map((event) => ({ id: event.id, status: 400, message: "Event type not accepted" }));
    return new Response(JSON.stringify({ successes, errors }), { status: 207 });
  });

describe("reportLiveScores", () => {
  it("skips cleanly without credentials and never touches the network", async () => {
    const fetchImpl = vi.fn();
    const outcome = await reportLiveScores({
      resultsPath: writeResultsFile(results),
      env: {},
      fetchImpl,
    });
    expect(outcome).toEqual({ status: "skipped", reason: "no-credentials" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("skips (with a warning) on a missing or unparseable ledger", async () => {
    const fetchImpl = vi.fn();
    const warn = vi.fn();
    const missing = await reportLiveScores({
      resultsPath: "/nonexistent/golden-live-results.json",
      env: credentials,
      fetchImpl,
      warn,
    });
    expect(missing).toEqual({ status: "skipped", reason: "no-results" });
    const malformed = await reportLiveScores({
      resultsPath: writeResultsFile({ nope: true }),
      env: credentials,
      fetchImpl,
      warn,
    });
    expect(malformed).toEqual({ status: "skipped", reason: "no-results" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it("POSTs the batch to the ingestion API with Basic auth", async () => {
    const fetchImpl = vi.fn(async () => okResponse());
    const outcome = await reportLiveScores({
      resultsPath: writeResultsFile(results),
      env: { ...credentials, LANGFUSE_BASE_URL: "https://langfuse.example.test/" },
      fetchImpl,
    });
    expect(outcome.status).toBe("sent");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://langfuse.example.test/api/public/ingestion");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from("pk:sk").toString("base64")}`,
    );
    const payload = JSON.parse(init.body as string) as { batch: { type: string }[] };
    expect(payload.batch).toHaveLength(10);
    expect(payload.batch.every((event) => event.type === "score-create")).toBe(true);
  });

  it("is accepted whole by an ingestion endpoint that rejects everything but scores", async () => {
    const warn = vi.fn();
    const outcome = await reportLiveScores({
      resultsPath: writeResultsFile(results),
      env: credentials,
      fetchImpl: v4IngestionFetch(),
      warn,
    });
    expect(outcome.status).toBe("sent");
    expect(warn).not.toHaveBeenCalled();
  });

  it("returns failed (never throws) on a refused request, naming the status alone", async () => {
    const warn = vi.fn();
    const outcome = await reportLiveScores({
      resultsPath: writeResultsFile(results),
      env: credentials,
      fetchImpl: vi.fn(
        async () => new Response(JSON.stringify({ message: "MWMARK refused" }), { status: 401 }),
      ),
      warn,
    });
    expect(outcome).toEqual({ status: "failed", message: "Langfuse ingestion returned HTTP 401" });
    expect(warn.mock.calls).toEqual([
      ["Live score write-back failed: Langfuse ingestion returned HTTP 401"],
    ]);
  });

  it("fails closed on partial ingestion errors and unparseable 2xx bodies", async () => {
    const warn = vi.fn();
    const partial = await reportLiveScores({
      resultsPath: writeResultsFile(results),
      env: credentials,
      fetchImpl: vi.fn(async () => okResponse({ errors: [{ status: 400, message: "MWMARK" }] })),
      warn,
    });
    expect(partial).toEqual({
      status: "failed",
      message: "partial ingestion failure (see Langfuse)",
    });
    expect(warn.mock.calls).toEqual([
      ["Live score write-back failed: partial ingestion failure (see Langfuse)"],
    ]);
    const unparseable = await reportLiveScores({
      resultsPath: writeResultsFile(results),
      env: credentials,
      fetchImpl: vi.fn(async () => new Response("not json", { status: 207 })),
      warn: vi.fn(),
    });
    expect(unparseable.status).toBe("failed");
  });

  it("returns failed (never throws) when fetch itself rejects, naming the error's type alone", async () => {
    const warn = vi.fn();
    const outcome = await reportLiveScores({
      resultsPath: writeResultsFile(results),
      env: credentials,
      fetchImpl: vi.fn(async () => {
        throw new TypeError("Failed to parse URL from MWMARK/api/public/ingestion");
      }),
      warn,
    });
    expect(outcome).toEqual({
      status: "failed",
      message: "Langfuse ingestion request failed (TypeError)",
    });
    expect(warn.mock.calls).toEqual([
      ["Live score write-back failed: Langfuse ingestion request failed (TypeError)"],
    ]);
  });

  it("names a thrown value whose type is not a plain identifier unknown", async () => {
    const error = new Error("MWMARK");
    error.name = "MWMARK https://example.test/";
    for (const thrown of [error, "MWMARK thrown as a string"]) {
      const outcome = await reportLiveScores({
        resultsPath: writeResultsFile(results),
        env: credentials,
        fetchImpl: vi.fn(async () => {
          throw thrown;
        }),
        warn: vi.fn(),
      });
      expect(outcome).toEqual({
        status: "failed",
        message: "Langfuse ingestion request failed (unknown)",
      });
    }
  });
});
