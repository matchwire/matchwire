import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { parse } from "yaml";
import type { ArtifactReceipt } from "@matchwire/evals/quality-artifacts";
import {
  DAY_MS,
  dailyGithub,
  diagnosisDocument,
  inventoryOf,
  producers,
  settledTrial,
  writerDocument,
} from "./testing/quality-daily-github-fixture";

// What the CLI imports, loaded in the collect phase (ADR-0178). Evaluating the CLI runs it.
await import("./testing/quality-daily-records");

const NOW = Date.parse("2026-12-20T03:00:00Z");
const RUN = 90;
let directory: string;
let github: ReturnType<typeof dailyGithub>;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "write-handoff-"));
  github = dailyGithub(NOW);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

async function handoff(mode: "prepare" | "receipt", receipt: ArtifactReceipt, attempt = 1) {
  const lines = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(Date, "now").mockImplementation(() => github.clock.now);
  vi.doMock("./testing/quality-collection-transport", () => ({
    collectionTransport: () => github.transport(),
  }));
  const output = join(directory, "output");
  for (const [key, value] of Object.entries({
    GITHUB_REF_NAME: "main",
    GITHUB_RUN_ID: String(RUN),
    GITHUB_RUN_ATTEMPT: String(attempt),
    GITHUB_OUTPUT: output,
    RUNNER_TEMP: directory,
    SOURCE_RECEIPT: JSON.stringify(receipt),
  }))
    vi.stubEnv(key, value);
  const previous = { argv: process.argv, exitCode: process.exitCode };
  process.argv = ["node", "handoff", mode];
  process.exitCode = 0;
  const read = (name: string) => {
    const path = join(directory, "quality-writer", name);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
  };
  try {
    vi.resetModules();
    await import("./testing/quality-write-handoff");
    return {
      exitCode: process.exitCode,
      line: JSON.parse(String(lines.mock.calls[0]?.[0])),
      output: existsSync(output) ? readFileSync(output, "utf8") : "",
      inventory: read("inventory.json"),
      diagnoses: read("diagnoses.json"),
      restore: read("restore.json"),
    };
  } finally {
    process.argv = previous.argv;
    process.exitCode = previous.exitCode;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.doUnmock("./testing/quality-collection-transport");
    vi.resetModules();
  }
}
/** The present run's diagnosis of a record of an earlier day. */
function present(change: (document: Record<string, unknown>) => void = () => {}) {
  const inventory = inventoryOf(github, github.attempt(80, NOW - DAY_MS, producers()));
  const document = diagnosisDocument(
    inventory,
    [0, 1].map((index) => settledTrial(inventory, index, NOW)),
  );
  const restore = github.attempt(81, NOW - DAY_MS, [
    { name: "Quality writer", payload: writerDocument(inventory, "pending") },
  ])["Quality writer"]!;
  const payload: Record<string, unknown> = { ...document, restore };
  change(payload);
  const jobs = github.attempt(RUN, NOW, [
    { name: "Quality diagnosis", payload },
    { name: "Quality writer", payload: writerDocument(inventory, "complete") },
  ]);
  return { inventory, restore, jobs, receipt: jobs["Quality diagnosis"]! };
}

test.each([
  ["with the last writer's document", false],
  ["without one", true],
])(
  "one diagnosis document becomes the writer's input %s, and no other run is read",
  async (_name, isFirst) => {
    const { inventory, restore, receipt } = present((document) => {
      if (isFirst) document.restore = null;
    });
    expect(await handoff("prepare", receipt)).toMatchObject({
      exitCode: 0,
      output: `restore=${!isFirst}\nready=true\n`,
      inventory,
      diagnoses: [receipt],
      restore: isFirst ? undefined : restore,
    });
    const runs = github.requests.flatMap((url) => url.match(/\/runs\/(\d+)/)?.[1] ?? []);
    expect(new Set(runs)).toEqual(new Set([String(RUN)]));
  },
);

test("a document that selects nothing says so and ends green", async () => {
  const receipt = github.attempt(RUN, NOW, [
    { name: "Quality diagnosis", payload: diagnosisDocument(null) },
  ])["Quality diagnosis"]!;
  expect(await handoff("prepare", receipt)).toMatchObject({
    exitCode: 0,
    line: { state: "nothing-to-write" },
    output: "ready=false\n",
    inventory: undefined,
  });
});

test("a rerun of the writer alone reads the diagnosis of the earlier attempt", async () => {
  const { receipt } = present();
  expect((await handoff("prepare", receipt, 2)).output).toContain("ready=true");
});

test.each([
  [
    "a selected record without a result",
    (receipt: ArtifactReceipt) => receipt,
    (document: Record<string, unknown>) => {
      document.results = [];
    },
    "diagnosis-results-missing",
  ],
  [
    "a document of another run",
    (receipt: ArtifactReceipt) => ({ ...receipt, source: { ...receipt.source, runId: 80 } }),
    undefined,
    "receipt-source",
  ],
  [
    "a document of another branch",
    (receipt: ArtifactReceipt) => ({ ...receipt, source: { ...receipt.source, branch: "next" } }),
    undefined,
    "receipt-source",
  ],
  [
    "a document of another job",
    (receipt: ArtifactReceipt) => ({ ...receipt, source: { ...receipt.source, jobId: 1 } }),
    undefined,
    "receipt-source",
  ],
  [
    "bytes that are not the receipt's",
    (receipt: ArtifactReceipt) => ({ ...receipt, digest: `sha256:${"0".repeat(64)}` }),
    undefined,
    "artifact-missing-or-mismatch",
  ],
])("%s is red and hands nothing to the writer", async (_name, forge, change, reason) => {
  const { receipt } = present(change);
  expect(await handoff("prepare", forge(receipt))).toMatchObject({
    exitCode: 1,
    line: { state: "failed", stage: "prepare", reason },
    output: "",
    diagnoses: undefined,
  });
});

test("the writer's own receipt is recorded, and the diagnosis job's is refused in its place", async () => {
  const { jobs, receipt } = present();
  const written = jobs["Quality writer"]!;
  expect((await handoff("receipt", written)).line).toEqual({ dailyReceipt: 1, receipt: written });
  expect(await handoff("receipt", receipt)).toMatchObject({
    exitCode: 1,
    line: { state: "failed", stage: "receipt", reason: "receipt-source" },
  });
});

test("only the writer job may write to the tracker, on main and in one non-cancelling group", () => {
  const workflow = parse(
    readFileSync(new URL("../../../.github/workflows/harness-tests.yml", import.meta.url), "utf8"),
  ) as {
    permissions?: unknown;
    jobs: Record<
      string,
      {
        if?: string;
        permissions?: string | Record<string, string>;
        concurrency?: unknown;
        steps?: { id?: string; env?: Record<string, string> }[];
      }
    >;
  };
  const files = (granted: unknown) =>
    granted === "write-all" || (granted as Record<string, string> | undefined)?.issues === "write";
  expect(files(workflow.permissions)).toBe(false);
  expect(
    Object.entries(workflow.jobs)
      .filter(([, job]) => files(job.permissions))
      .map(([id]) => id),
  ).toEqual(["quality-write-normal"]);
  const writer = workflow.jobs["quality-write-normal"]!;
  expect(writer.if).toContain("github.ref == 'refs/heads/main' &&");
  // The destination comes from the repository's own configuration, never from an artifact.
  expect(writer.steps?.find((step) => step.id === "write")?.env?.QUALITY_CONFIG).toBe(
    "${{ vars.MW_QUALITY_GITHUB_CONFIG }}",
  );
  expect(writer.concurrency).toEqual({
    group: "quality-product-writer",
    "cancel-in-progress": false,
  });
});
