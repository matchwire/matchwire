// A writer run an exception ended says on its one line where it was and what stopped it, in
// fixed words, digits and key names (docs/decisions/0223, 0224).
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, test } from "vitest";
import { z } from "zod";
import { EvidenceMismatch, hash } from "@matchwire/evals/quality-artifacts";
import { config as githubConfig } from "@matchwire/evals/quality-github-fixture";
import { GitHubPending } from "@matchwire/evals/quality-github-transport";
import { CapacityError } from "@matchwire/evals/quality-storage";
import { WriterFault } from "@matchwire/evals/quality-writer";
import { ghFailure } from "./testing/quality-stop-line";
import { writeInventory } from "./testing/quality-write-inventory";
import {
  countReads,
  readOperation,
  WRITER_REFUSALS,
  WriterReadFailed,
  writerStop,
} from "./testing/quality-write-stop";

// Budgets for a test that spawns the tsx CLI (docs/decisions/0178).
const CLI_TEST_TIMEOUT_MS = 300_000;
const CLI_CHILD_TIMEOUT_MS = 150_000;

const REPO = "test/repo";
const SHA = "a".repeat(40);
const RUN = 9;
// Planted wherever a failure's own text lives; no line and no stream of the CLI may hold it.
const SENTINEL = "sentinel-3f9c1d7a";
const REPOSITORY_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

function record() {
  const occurrence = randomUUID(),
    digest = hash(Buffer.from('{"complete":"original"}'));
  const source = { repo: REPO, branch: "main", sha: SHA, workflow: "eval.yml", runId: 7 };
  const evidence = {
    id: 50,
    digest,
    kind: "quality-evidence",
    source: { ...source, attempt: 1, jobId: 11 },
  };
  return {
    version: 1,
    source: { ...source, attempt: 1 },
    jobs: [11],
    evidence: [evidence],
    trials: [{ occurrence, digest, artifactId: 50, jobId: 11 }],
  };
}

/** One record and a `gh` whose every call fails the way `gh` reports an HTTP failure. */
function world() {
  const root = mkdtempSync(join(tmpdir(), "quality-write-stop-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(root, "inventory.json"), JSON.stringify(record()));
  writeFileSync(join(root, "causes.json"), "{}");
  writeFileSync(join(root, "github.json"), JSON.stringify(githubConfig));
  writeFileSync(join(root, "diagnoses.json"), "[]");
  writeFileSync(
    join(bin, "gh"),
    `#!${process.execPath}
process.stdout.write(JSON.stringify({message:'${SENTINEL}'}));
process.stderr.write('gh: ${SENTINEL} (HTTP 502)\\n');
process.exit(1);`,
    { mode: 0o700 },
  );
  let runs = 0;
  const run = (
    inventory = join(root, "inventory.json"),
    actions = true,
    input: "causes" | "diagnoses" = "diagnoses",
  ) => {
    const outputs = join(root, `outputs-${++runs}`);
    writeFileSync(outputs, "");
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        fileURLToPath(import.meta.resolve("tsx")),
        fileURLToPath(new URL("./testing/quality-write-cli.ts", import.meta.url)),
        "--inventory",
        inventory,
        `--${input}`,
        join(root, `${input}.json`),
        "--store",
        join(root, `store-${runs}`),
        "--repo",
        REPO,
        "--github-config",
        join(root, "github.json"),
      ],
      {
        encoding: "utf8",
        timeout: CLI_CHILD_TIMEOUT_MS,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          ...(actions ? { GITHUB_ACTIONS: "true" } : {}),
          GITHUB_REPOSITORY: REPO,
          GITHUB_RUN_ID: String(RUN),
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_OUTPUT: outputs,
          // A token with a line break is refused before any connection is opened.
          GH_TOKEN: `${SENTINEL}\n`,
        },
      },
    );
    expect({ status: result.status, signal: result.signal }, result.stderr).toEqual({
      status: 1,
      signal: null,
    });
    expect(result.stdout + result.stderr + readFileSync(outputs, "utf8")).not.toContain(SENTINEL);
    return JSON.parse(result.stdout.trim());
  };
  return { root, run, close: () => rmSync(root, { recursive: true, force: true }) };
}

test(
  "a run whose reads of its own run fail names the stage, the read and its HTTP status",
  () => {
    const w = world();
    try {
      const read = { operation: "metadata", kind: "http", status: 502 };
      expect(w.run()).toEqual({
        state: "pending",
        reason: "publication-source-unread",
        stage: "source",
        cause: "read",
        read,
        failedReads: 3,
        lastFailedRead: read,
      });
    } finally {
      w.close();
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

test(
  "a run stopped by its input names the invocation and the kind of input failure",
  () => {
    const w = world();
    try {
      const stopped = (stop: object) => ({
        state: "pending",
        reason: "writer-input-or-connection-unavailable",
        stage: "invocation",
        ...stop,
        failedReads: 0,
      });
      const garbage = join(w.root, "garbage.json");
      writeFileSync(garbage, `{"${SENTINEL}":`);
      expect(w.run(garbage)).toEqual(stopped({ cause: "shape", shape: "json" }));

      const misshapen = join(w.root, "misshapen.json");
      writeFileSync(misshapen, JSON.stringify({ ...record(), jobs: SENTINEL }));
      expect(w.run(misshapen)).toEqual(stopped({ cause: "shape", shape: "jobs" }));

      expect(w.run(join(w.root, `${SENTINEL}.json`))).toEqual(
        stopped({ cause: "file", code: "ENOENT" }),
      );

      // A job never brings its own causes. A person at a terminal does: the same record then
      // reaches the tracker, and the token it holds is refused.
      expect(w.run(undefined, true, "causes")).toEqual(
        stopped({ cause: "refusal", refusal: "write-input" }),
      );
      expect(w.run(undefined, false, "causes")).toEqual({
        state: "pending",
        reason: "writer-input-or-connection-unavailable",
        stage: "scope",
        cause: "github-writer",
        code: "credential",
        failedReads: 0,
      });
    } finally {
      w.close();
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

test("the inventory tells its caller which part it is reading before a read of that part fails", async () => {
  const reads = countReads();
  const stages: string[] = [];
  const root = mkdtempSync(join(tmpdir(), "quality-write-stop-"));
  try {
    const failure = await writeInventory(
      record() as never,
      {
        repo: REPO,
        directory: root,
        get: (endpoint: string) => {
          throw reads.failed(readOperation(endpoint, "GET"), { kind: "http", status: 503 });
        },
        download: () => {
          throw new Error("unreached");
        },
        stage: (name: string) => stages.push(name),
      } as never,
    ).catch((error: unknown) => error);
    expect(stages).toEqual(["diagnoses", "originals"]);
    expect({ ...writerStop(failure), ...reads.report() }).toEqual({
      cause: "read",
      read: { operation: "metadata", kind: "http", status: 503 },
      failedReads: 1,
      lastFailedRead: { operation: "metadata", kind: "http", status: 503 },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stop is told by its kind, and nothing of the exception's own text is kept", () => {
  expect(writerStop(new GitHubPending("download"))).toEqual({
    cause: "github-writer",
    code: "download",
  });
  expect(writerStop(new GitHubPending(SENTINEL))).toEqual({
    cause: "github-writer",
    code: "unlisted",
  });
  expect(writerStop(new WriterFault(SENTINEL))).toEqual({ cause: "writer" });
  expect(writerStop(new CapacityError())).toEqual({ cause: "storage" });
  const refusal = z
    .object({ run: z.object({ [SENTINEL]: z.string(), head_sha: z.string() }) })
    .safeParse({ run: { [SENTINEL]: 1, head_sha: "x" } });
  expect(writerStop(refusal.error)).toEqual({ cause: "shape", shape: "run.?" });
  // A record's keys are data: an id, a file name or a token-shaped key is never printed.
  const keyed = (key: string) =>
    writerStop(z.record(z.string(), z.strictObject({})).safeParse({ [key]: 1 }).error);
  for (const key of [
    randomUUID(),
    "writer-0a1b.json",
    "ghp_0123456789abcdefABCDEF",
    "a".repeat(33),
  ])
    expect(keyed(key)).toEqual({ cause: "shape", shape: "?" });
  expect(keyed("head_sha")).toEqual({ cause: "shape", shape: "head_sha" });
  expect(writerStop(z.string().safeParse(SENTINEL.length).error)).toEqual({
    cause: "shape",
    shape: "root",
  });
  expect(
    writerStop(Object.assign(new Error(SENTINEL), { code: "EACCES", syscall: "open" })),
  ).toEqual({ cause: "file", code: "EACCES" });
  expect(
    writerStop(Object.assign(new Error(SENTINEL), { code: SENTINEL, syscall: "open" })),
  ).toEqual({ cause: "file", code: "unlisted" });
  expect(writerStop(new EvidenceMismatch("artifact-expired"))).toEqual({
    cause: "refusal",
    refusal: "artifact-expired",
  });
  for (const unlisted of [new Error(SENTINEL), new Error(""), SENTINEL, undefined, null])
    expect(writerStop(unlisted)).toEqual({ cause: "refusal", refusal: "unlisted" });
});

test("a failed read is counted whoever catches it, and only its kind and status are read", () => {
  expect(readOperation("repos/o/r/actions/runs/1/attempts/1", "GET")).toBe("metadata");
  expect(readOperation("repos/o/r/actions/runs/1/artifacts?per_page=100&page=1", "GET")).toBe(
    "metadata",
  );
  expect(readOperation("repos/o/r/actions/runs/1/attempts/1/jobs?per_page=100", "GET")).toBe(
    "jobs",
  );
  expect(readOperation("repos/o/r/actions/artifacts/5/zip", "GET")).toBe("artifact-api");
  expect(readOperation("repos/o/r/issues/5/comments", "POST")).toBe("other");

  const stderr = Buffer.from(`gh: ${SENTINEL} (HTTP 404)\ngh: ${SENTINEL} (HTTP 503)\n`);
  expect(ghFailure({ stderr, stdout: SENTINEL })).toEqual({ kind: "http", status: 503 });
  expect(ghFailure({ code: "ETIMEDOUT", stderr })).toEqual({ kind: "timeout", status: "unknown" });
  expect(ghFailure({ stderr: SENTINEL })).toEqual({ kind: "transport", status: "unknown" });
  expect(ghFailure(SENTINEL)).toEqual({ kind: "transport", status: "unknown" });

  const reads = countReads();
  expect(reads.report()).toEqual({ failedReads: 0 });
  const first = reads.failed("jobs", ghFailure({ stderr }));
  expect(first).toBeInstanceOf(WriterReadFailed);
  expect(first.message).toBe("read-failed");
  reads.failed("artifact-api", { kind: "parse", status: "unknown" });
  // A check that answered the failed read with its own refusal still leaves the read on the line.
  expect({ ...writerStop(new Error("artifact-not-found")), ...reads.report() }).toEqual({
    cause: "refusal",
    refusal: "artifact-not-found",
    failedReads: 2,
    lastFailedRead: { operation: "artifact-api", kind: "parse", status: "unknown" },
  });
  expect(writerStop(first)).toEqual({
    cause: "read",
    read: { operation: "jobs", kind: "http", status: 503 },
  });
});

/** The files on the daily writer's path; a check thrown elsewhere prints as `unlisted`. */
const REFUSAL_FILES = [
  "apps/backend/src/testing/quality-admission.ts",
  "apps/backend/src/testing/quality-diagnosis-checkpoint.ts",
  "apps/backend/src/testing/quality-write-checkpoint.ts",
  "apps/backend/src/testing/quality-write-cli.ts",
  "apps/backend/src/testing/quality-write-consumer.ts",
  "apps/backend/src/testing/quality-write-inventory.ts",
  "packages/evals/src/quality-artifacts.ts",
  "packages/evals/src/quality-collection.ts",
  "packages/evals/src/quality-outcomes.ts",
  "packages/evals/src/quality-storage.ts",
];

/**
 * Every fixed word a file can throw, read with TypeScript's parser: each `new <Class>("<word>")`
 * of a class named as an error, thrown at once or held first. A message built from an
 * expression is not a fixed word and prints as `unlisted`.
 */
function thrownWords(file: string) {
  const source = ts.createSourceFile(
    file,
    readFileSync(join(REPOSITORY_ROOT, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const words: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      /(?:Error|Mismatch|Unavailable)$/.test(node.expression.text)
    ) {
      const word = node.arguments?.[0];
      if (word && ts.isStringLiteralLike(word)) words.push(word.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return words;
}

test("the listed refusals are exactly the fixed words the daily writer's files throw", () => {
  const thrown = REFUSAL_FILES.map(thrownWords);
  // Each file contributes: a walk that read nothing would agree with any list.
  for (const [at, words] of thrown.entries())
    expect(words.length, REFUSAL_FILES[at]).toBeGreaterThan(0);
  expect([...WRITER_REFUSALS]).toEqual([...new Set(thrown.flat())].sort());
  for (const word of WRITER_REFUSALS) expect(word).toMatch(/^[a-z][a-z0-9-]{1,63}$/);
});
