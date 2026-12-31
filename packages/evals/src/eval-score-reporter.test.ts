import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  EVAL_SCORE_ENVIRONMENT,
  buildIngestionBatch,
  promptfooScores,
  reportEvalScores,
} from "./eval-score-reporter";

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

const promptfooResults = {
  results: { stats: { successes: 8, failures: 2 } },
};

/** Writes fixture files into a temp dir and returns the reporter path options. */
function fixturePaths(files: { promptfoo?: unknown | string }) {
  const dir = makeTempDir("eval-score-reporter-");
  const promptfooResultsPath = join(dir, "promptfoo-results.json");
  if (files.promptfoo !== undefined) {
    writeFileSync(
      promptfooResultsPath,
      typeof files.promptfoo === "string" ? files.promptfoo : JSON.stringify(files.promptfoo),
    );
  }
  return { promptfooResultsPath };
}

const okResponse = () =>
  new Response(JSON.stringify({ successes: [], errors: [] }), { status: 207 });

const credentials = {
  LANGFUSE_PUBLIC_KEY: "pk-test",
  LANGFUSE_SECRET_KEY: "sk-test",
  LANGFUSE_BASE_URL: "https://langfuse.example",
} as NodeJS.ProcessEnv;

describe("promptfooScores", () => {
  it("derives the pass rate from successes/failures", () => {
    expect(promptfooScores(promptfooResults)).toEqual([
      { name: "promptfoo.pass_rate", value: 0.8 },
    ]);
  });

  it("counts errored cases against the pass rate (promptfoo's own definition)", () => {
    expect(
      promptfooScores({ results: { stats: { successes: 1, failures: 0, errors: 9 } } }),
    ).toEqual([{ name: "promptfoo.pass_rate", value: 0.1 }]);
  });

  it("emits nothing when the run had zero cases", () => {
    expect(promptfooScores({ results: { stats: { successes: 0, failures: 0 } } })).toEqual([]);
  });

  it("emits additive per-lane scores alongside the aggregate", () => {
    const scores = promptfooScores({
      results: {
        stats: { successes: 3, failures: 1 },
        results: [
          { vars: { task: "rewrite" }, success: true },
          { vars: { task: "rewrite" }, success: false },
          { vars: { task: "classify_private_condition" }, success: true },
          { vars: { task: "classify_private_condition" }, success: true },
        ],
      },
    });
    expect(scores).toEqual([
      { name: "promptfoo.pass_rate", value: 0.75 },
      { name: "promptfoo.pass_rate.classify_private_condition", value: 1 },
      { name: "promptfoo.pass_rate.rewrite", value: 0.5 },
    ]);
  });

  it("counts an errored per-lane row against its lane", () => {
    const scores = promptfooScores({
      results: {
        stats: { successes: 1, failures: 0, errors: 1 },
        results: [
          { vars: { task: "rewrite" }, success: true },
          { vars: { task: "rewrite" }, error: "judge timed out" },
        ],
      },
    });
    expect(scores).toEqual([
      { name: "promptfoo.pass_rate", value: 0.5 },
      { name: "promptfoo.pass_rate.rewrite", value: 0.5 },
    ]);
  });
});

describe("buildIngestionBatch", () => {
  const twoScores = [
    { name: "promptfoo.pass_rate.rewrite", value: 0.9 },
    { name: "promptfoo.pass_rate", value: 0.8 },
  ];

  it("emits exactly one score-create event per score and no trace", () => {
    const { batch } = buildIngestionBatch(twoScores, {
      traceId: "trace-1",
      timestamp: "2026-07-03T00:00:00.000Z",
      runUrl: "https://ci/run/1",
    });
    expect(batch).toHaveLength(twoScores.length);
    expect(new Set(batch.map((event) => event.type))).toEqual(new Set(["score-create"]));
    for (const event of batch) {
      expect(event.body).toMatchObject({
        traceId: "trace-1",
        dataType: "NUMERIC",
        environment: EVAL_SCORE_ENVIRONMENT,
        comment: "https://ci/run/1",
        metadata: { runUrl: "https://ci/run/1" },
      });
    }
    expect(batch.map((event) => event.body.name)).toEqual([
      "promptfoo.pass_rate.rewrite",
      "promptfoo.pass_rate",
    ]);
  });

  it("puts neither a comment nor metadata on the scores when the run has no URL", () => {
    const { batch } = buildIngestionBatch(twoScores, {
      traceId: "trace-1",
      timestamp: "2026-07-03T00:00:00.000Z",
    });
    expect(batch).toHaveLength(twoScores.length);
    for (const event of batch) {
      expect(event.body).not.toHaveProperty("comment");
      expect(event.body).not.toHaveProperty("metadata");
    }
  });
});

describe("reportEvalScores", () => {
  it("sends every collected score to the ingestion endpoint", async () => {
    const fetchImpl = vi.fn(async () => okResponse());
    const warn = vi.fn();
    const outcome = await reportEvalScores({
      ...fixturePaths({
        promptfoo: {
          results: {
            stats: { successes: 1, failures: 1 },
            results: [
              { vars: { task: "rewrite" }, success: true },
              { vars: { task: "rewrite" }, success: false },
            ],
          },
        },
      }),
      env: credentials,
      fetchImpl,
      warn,
    });
    expect(warn).not.toHaveBeenCalled();
    expect(outcome.status).toBe("sent");
    if (outcome.status !== "sent") throw new Error("unreachable");
    expect(outcome.scores).toEqual([
      { name: "promptfoo.pass_rate", value: 0.5 },
      { name: "promptfoo.pass_rate.rewrite", value: 0.5 },
    ]);

    expect(fetchImpl).toHaveBeenCalledOnce();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://langfuse.example/api/public/ingestion");
    expect(new Headers(init.headers).get("Authorization")).toBe(
      `Basic ${Buffer.from("pk-test:sk-test").toString("base64")}`,
    );
    const payload = JSON.parse(String(init.body)) as {
      batch: { type: string; body: { name: string; value?: number; environment: string } }[];
    };
    expect(payload.batch.map((event) => event.type)).toEqual(["score-create", "score-create"]);
    expect(payload.batch.map(({ body }) => ({ name: body.name, value: body.value }))).toEqual(
      outcome.scores,
    );
    expect(payload.batch.every(({ body }) => body.environment === "ci")).toBe(true);
  });

  it("falls back to the default base URL when LANGFUSE_BASE_URL is empty (unset repo secret)", async () => {
    const fetchImpl = vi.fn(async () => okResponse());
    await reportEvalScores({
      ...fixturePaths({ promptfoo: promptfooResults }),
      env: { ...credentials, LANGFUSE_BASE_URL: "" } as NodeJS.ProcessEnv,
      fetchImpl,
      warn: vi.fn(),
    });
    const [url] = fetchImpl.mock.calls[0] as unknown as [string];
    expect(url).toBe("https://cloud.langfuse.com/api/public/ingestion");
  });

  it("skips without credentials and never calls the API", async () => {
    const fetchImpl = vi.fn(async () => okResponse());
    const outcome = await reportEvalScores({
      ...fixturePaths({ promptfoo: promptfooResults }),
      env: {} as NodeJS.ProcessEnv,
      fetchImpl,
    });
    expect(outcome).toEqual({ status: "skipped", reason: "no-credentials" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("resolves to a warned failure (never throws) on a refused request, naming the status alone", async () => {
    const warn = vi.fn();
    const outcome = await reportEvalScores({
      ...fixturePaths({ promptfoo: promptfooResults }),
      env: credentials,
      fetchImpl: vi.fn(
        async () => new Response(JSON.stringify({ message: "MWMARK refused" }), { status: 401 }),
      ),
      warn,
    });
    expect(outcome).toEqual({ status: "failed", message: "Langfuse ingestion returned HTTP 401" });
    expect(warn.mock.calls).toEqual([
      ["Score write-back failed: Langfuse ingestion returned HTTP 401"],
    ]);
  });

  it("treats per-event errors in a 207 as a failure, without the events' text", async () => {
    const warn = vi.fn();
    const outcome = await reportEvalScores({
      ...fixturePaths({ promptfoo: promptfooResults }),
      env: credentials,
      fetchImpl: vi.fn(
        async () =>
          new Response(
            JSON.stringify({ successes: [], errors: [{ status: 400, message: "MWMARK" }] }),
            { status: 207 },
          ),
      ),
      warn,
    });
    expect(outcome).toEqual({
      status: "failed",
      message: "partial ingestion failure (see Langfuse)",
    });
    expect(warn.mock.calls).toEqual([
      ["Score write-back failed: partial ingestion failure (see Langfuse)"],
    ]);
  });

  it("names a thrown fetch error by its type alone", async () => {
    const warn = vi.fn();
    const outcome = await reportEvalScores({
      ...fixturePaths({ promptfoo: promptfooResults }),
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
      ["Score write-back failed: Langfuse ingestion request failed (TypeError)"],
    ]);
  });

  it("names a thrown value whose type is not a plain identifier unknown", async () => {
    const error = new Error("MWMARK");
    error.name = "MWMARK https://example.test/";
    for (const thrown of [error, "MWMARK thrown as a string"]) {
      const outcome = await reportEvalScores({
        ...fixturePaths({ promptfoo: promptfooResults }),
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

  it("treats an unparseable 207/2xx body as a failure", async () => {
    const warn = vi.fn();
    const outcome = await reportEvalScores({
      ...fixturePaths({ promptfoo: promptfooResults }),
      env: credentials,
      fetchImpl: vi.fn(async () => new Response("not json{", { status: 207 })),
      warn,
    });
    expect(outcome.status).toBe("failed");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("unparseable"));
  });

  it.each([
    ["missing", undefined],
    ["invalid JSON", "not json{"],
    ["invalid stats", { results: { stats: { successes: "eight", failures: 2 } } }],
  ])(
    "skips %s Promptfoo results with one source warning and no ingestion",
    async (_name, promptfoo) => {
      const fetchImpl = vi.fn(async () => okResponse());
      const warn = vi.fn();
      const outcome = await reportEvalScores({
        ...fixturePaths({ promptfoo }),
        env: credentials,
        fetchImpl,
        warn,
      });
      expect(outcome).toEqual({ status: "skipped", reason: "no-scores" });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Skipping Promptfoo results"));
    },
  );

  it("skips a zero-case run without sending an empty success or warning", async () => {
    const fetchImpl = vi.fn(async () => okResponse());
    const warn = vi.fn();
    const outcome = await reportEvalScores({
      ...fixturePaths({ promptfoo: { results: { stats: { successes: 0, failures: 0 } } } }),
      env: credentials,
      fetchImpl,
      warn,
    });
    expect(outcome).toEqual({ status: "skipped", reason: "no-scores" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});
