import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { APICallError } from "ai";
import { afterAll, expect, it } from "vitest";
import { EMBEDDING_MODEL } from "../../embed";
import { MATCH_RANKER_VERSION, MATCH_RANKER_VERSION_DENSE } from "../../match";
import type { EmbedTexts } from "../../reindex";
import { deterministicEmbedTexts } from "../deterministic-embedding";
import { goldenLiveResultsSchema } from "./live-results";
import { runGoldenLive } from "./live-run";
import { goldenMatchCases } from "./run";

// Every temp directory this file makes, removed once its tests are done.
const TEMP_DIRS: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "golden-live-"));
  TEMP_DIRS.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true });
});

function expectStepSummaryLanded(summaryPath: string) {
  const summary = readFileSync(summaryPath, "utf8");
  expect(summary).toContain("Golden retrieval — live embedding lane");
  expect(summary).toContain(MATCH_RANKER_VERSION_DENSE);
}

/**
 * Exercise the live runner end-to-end with a stub embedder injected at the seam — the full
 * seed → score → ledger-write path, key-free and deterministic, so it runs
 * in the ordinary db-int lane. Only the real-`embedTexts` resolution (unit
 * tested) and the paid API call differ in the nightly run.
 */

it("produces a schema-valid golden-live-results.json for both modes from an injected embedder", {
  timeout: 240_000,
}, async () => {
  let embedCallCount = 0;
  const stubEmbed: EmbedTexts = async (texts) => {
    embedCallCount += 1;
    return deterministicEmbedTexts(texts);
  };
  const outPath = join(makeTempDir(), "golden-live-results.json");
  const summaryPath = join(makeTempDir(), "summary.md");

  const returned = await runGoldenLive({
    outPath,
    embed: stubEmbed,
    env: { GITHUB_SHA: "cafe1234", GITHUB_STEP_SUMMARY: summaryPath },
  });

  // The injected embedder actually seeded the corpus (no key involved).
  expect(embedCallCount).toBeGreaterThan(0);

  // The written ledger entry parses and matches the returned value.
  const written = goldenLiveResultsSchema.parse(JSON.parse(readFileSync(outPath, "utf8")));
  expect(written).toEqual(returned);

  // All MATCH-direction golden cases, both capability modes, correct ranker
  // identities. The live lane scores the match engine only — the
  // `person->persons` similarity cases stay on the deterministic PR gate
  // (their lane is dense-only by construction and gains nothing from the
  // paid hybrid/dense comparison).
  expect(written.modes.hybrid.rankerVersion).toBe(MATCH_RANKER_VERSION);
  expect(written.modes.denseOnly.rankerVersion).toBe(MATCH_RANKER_VERSION_DENSE);
  const caseIds = goldenMatchCases.map((entry) => entry.id);
  expect(caseIds.length).toBeGreaterThan(0);
  expect(written.modes.hybrid.perCase.map((entry) => entry.caseId)).toEqual(caseIds);
  expect(written.modes.denseOnly.perCase.map((entry) => entry.caseId)).toEqual(caseIds);

  // The ledger records the EFFECTIVE embedding model and the CI commit.
  expect(written.embeddingModel).toBe(EMBEDDING_MODEL);
  expect(written.commit).toBe("cafe1234");

  // The step summary landed in $GITHUB_STEP_SUMMARY.
  expectStepSummaryLanded(summaryPath);
});

/**
 * The failing night, end to end: the embedder at the seam throws the SDK's
 * error (built by hand — no provider is called), the re-index path wraps it,
 * and what the runner rejects with is the one line a job log may show.
 */
it("rejects with the named failure and writes no ledger when the embedder fails", {
  timeout: 120_000,
}, async () => {
  const markers = [
    "MARK-WORDING-4d1c",
    "MARK-URL-9e27",
    "MARK-SENT-b630",
    "MARK-HEADER-51fa",
    "MARK-BODY-c08d",
    "MARK-DATA-7a92",
  ] as const;
  const [wording, url, sent, header, body, data] = markers;
  let embedCallCount = 0;
  const failingEmbed: EmbedTexts = async () => {
    embedCallCount += 1;
    throw new APICallError({
      message: `Incorrect key provided: ${wording}`,
      url: `https://provider.invalid/v1/embeddings?trace=${url}`,
      requestBodyValues: { input: [sent] },
      statusCode: 401,
      responseHeaders: { "x-request-id": header },
      responseBody: JSON.stringify({ error: { message: body } }),
      isRetryable: false,
      data: { error: { message: data, code: "invalid_api_key" } },
    });
  };
  const outPath = join(makeTempDir(), "golden-live-results.json");
  const summaryPath = join(makeTempDir(), "summary.md");

  const rejection: unknown = await runGoldenLive({
    outPath,
    embed: failingEmbed,
    env: { GITHUB_SHA: "cafe1234", GITHUB_STEP_SUMMARY: summaryPath },
  }).then(
    () => {
      throw new Error("the run must reject when the embedder fails");
    },
    (error: unknown) => error,
  );

  expect(embedCallCount).toBeGreaterThan(0);
  expect(rejection).toBeInstanceOf(Error);
  const failure = rejection as Error;
  expect(failure.message).toBe("live golden lane: embedding failed (provider_401_invalid_api_key)");
  expect(Object.getPrototypeOf(failure)).toBe(Error.prototype);
  expect("cause" in failure).toBe(false);
  expect(Object.getOwnPropertyNames(failure).sort()).toEqual(["message", "stack"]);
  const printable = `${inspect(failure, { depth: null, showHidden: true })}\n${failure.stack ?? ""}`;
  expect(markers.filter((marker) => printable.includes(marker))).toEqual([]);

  expect(existsSync(outPath)).toBe(false);
  expect(existsSync(summaryPath)).toBe(false);
});
