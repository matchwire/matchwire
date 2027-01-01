import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hash } from "@matchwire/evals/quality-artifacts";
import {
  config,
  nativeFixture,
  nativeIssue,
  status,
} from "@matchwire/evals/quality-github-fixture";
import { GitHubWriterAdapter } from "@matchwire/evals/quality-github-writer";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { replayGitHubRepair } from "./testing/quality-github-replay";
import * as worker from "./testing/quality-record-owner";
import { mcpBase, mcpOriginal } from "./testing/quality-replayability-fixture";

const checkout = mkdtempSync(join(tmpdir(), "quality-github-"));
const owner = "github:11:101:1";
const source = "a".repeat(40);
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
let sha: string;

beforeAll(() => {
  const testing = join(checkout, "apps/backend/src/testing");
  const modules = join(checkout, "apps/backend/node_modules");
  mkdirSync(testing, { recursive: true });
  mkdirSync(modules, { recursive: true });
  symlinkSync(
    dirname(createRequire(import.meta.url).resolve("tsx/package.json")),
    join(modules, "tsx"),
  );
  writeFileSync(
    join(testing, "quality-record-worker.ts"),
    `
    if (process.argv[2] === "cleanup") process.exit(0);
    process.once("message", ({record, executionSha}) => {
      record.executionSha = executionSha;
      for (const op of record.operations)
        for (const check of op.checks) check.status = "passed";
      process.send({result:{record,cleanup:"passed",raw:"private-worker-output"}},()=>process.exit(0));
    });`,
  );
  git("init", "--quiet");
  git("add", "apps/backend/src/testing");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "--no-gpg-sign",
    "-s",
    "-m",
    "Synthetic worker",
  );
  sha = git("rev-parse", "HEAD");
});
afterAll(() => rmSync(checkout, { recursive: true, force: true }));
afterEach(() => {
  vi.restoreAllMocks();
});

async function scenario(changeSecond?: (record: ReturnType<typeof mcpBase>) => void) {
  const github = nativeFixture();
  const issue = nativeIssue();
  issue.body = "private-issue-body https://example.invalid/untrusted";
  issue.status = status.started;
  issue.labels.push({ id: 36, name: "verification-pending" });
  github.issues.push(issue);
  const writer = new GitHubWriterAdapter(github.transport(), config);
  const originals = [];
  for (const expectation of ["success", "refusal"] as const) {
    const record = mcpOriginal(mcpBase(source), "observed", "completed", 1);
    record.operations = record.operations.map((op) => structuredClone(op));
    const operation = record.operations[0];
    if (!operation) throw new Error("fixture");
    operation.action.tool = "get_job_posting";
    operation.action.expect = expectation;
    operation.observation = expectation;
    const id = expectation === "success" ? "job-owned" : "refusal-no-effects";
    operation.action.checks = [id];
    operation.checks = [{ id, status: "violation" }];
    if (expectation === "refusal") changeSecond?.(record);
    const bytes = Buffer.from(
      JSON.stringify(
        expectation === "success"
          ? record
          : {
              version: 1,
              kind: "quality-evidence",
              source: {
                repo: config.repository,
                branch: "main",
                workflow: "harness-tests.yml",
                runId: 1,
                jobId: 2,
                attempt: 1,
                sha: source,
              },
              payload: {
                version: 1,
                run: { id: 1, name: record.run.id },
                job: { id: 2, name: record.run.job },
                record,
              },
            },
      ),
    );
    const digest = hash(bytes),
      title = `quality-original:${digest}`,
      occurrence = record.artifactId;
    const prepared = await writer.prepareOriginal(owner, occurrence, bytes, title);
    await prepared.transfer();
    const reference = await writer.publishOriginal(owner, prepared.reference, title);
    originals.push({ reference, digest, occurrence, bytes: bytes.length });
  }
  github.calls.length = 0;
  const repair = {
    destination: structuredClone(config),
    owner,
    merge: { owner, repositoryId: 11, pull: 3, sha },
    originals,
  };
  const options = {
    checkout,
    databaseUrl: "postgres://test:private-credential@127.0.0.1/test",
    budgetMs: 60000,
  };
  const resume = () => replayGitHubRepair(repair, { ...options, transport: github.transport() });
  return { github, issue, repair, options, resume };
}

it("resumes both originals after interruption and returns only local evidence at the merge", async () => {
  const { github, repair, resume } = await scenario();
  github.lose.add("download");
  expect(await resume()).toMatchObject({ state: "pending", reason: "originals", results: [] });
  const replay = vi.spyOn(worker, "runQualityReplay");
  const result = await resume();
  expect(result).toEqual({
    state: "passed",
    repair,
    results: ["passed", "expected_refusal"].map((status) => ({
      sha,
      status,
      completedChecks: 1,
      violations: [],
      usage: { kind: "unknown" },
    })),
  });
  expect(
    replay.mock.calls.map(([record, revision, options]) => [
      (record as { artifactId: string }).artifactId,
      revision,
      options.checkout,
    ]),
  ).toEqual(repair.originals.map((o) => [o.occurrence, sha, checkout]));
  expect(
    github.calls.filter((c) => !c.startsWith("GET ") && c !== "download" && c !== "POST /graphql"),
  ).toEqual([]);
  expect(github.calls.join(" ")).not.toContain("example.invalid");
}, 65000);

it("withholds replay when the owner, scope, dependencies or complete inventory change", async () => {
  const replay = vi.spyOn(worker, "runQualityReplay").mockRejectedValue(new Error("unexpected"));
  const cases: ((s: Awaited<ReturnType<typeof scenario>>) => void)[] = [
    ({ issue }) => {
      issue.id++;
    },
    ({ issue }) => {
      issue.repository_url = "https://api.github.com/repos/other/repo";
    },
    ({ repair }) => {
      repair.merge.owner = "github:12:101:1";
    },
    ({ repair }) => {
      repair.destination.releaseId++;
    },
    ({ repair }) => {
      repair.destination.selection.id++;
    },
    ({ issue }) => issue.labels.push({ id: 39, name: "needs-human" }),
    ({ github }) => {
      github.issues.push(nativeIssue(102, 2));
      github.blocks.set(102, [101]);
    },
    ({ github }) => github.lose.add("assets"),
    ({ repair }) => repair.originals.pop(),
    ({ github }) => github.assets.pop(),
    ({ repair }) => repair.originals.copyWithin(1, 0),
    ({ repair }) =>
      repair.originals.slice(1).forEach((o) => {
        o.occurrence = "00000000-0000-4000-8000-000000000000";
      }),
    ({ github }) => github.contents.get(302)?.fill(0),
    ({ repair }) => {
      repair.merge.sha = source;
    },
    ({ options }) => {
      options.budgetMs = 0;
    },
  ];
  for (const change of cases) {
    const s = await scenario();
    change(s);
    expect((await s.resume()).state, String(change)).toBe("pending");
    expect(replay, String(change)).not.toHaveBeenCalled();
  }
  const { github, repair, options } = await scenario();
  const controller = new AbortController();
  github.override(() => {
    controller.abort();
    return undefined;
  });
  const stopped = await replayGitHubRepair(repair, {
    ...options,
    transport: github.transport(),
    signal: controller.signal,
  });
  expect(stopped).toMatchObject({ state: "pending", reason: "budget-stop" });
  expect(github.calls).toHaveLength(1);

  const unsupported = await scenario((record) => {
    record.executionSha = sha;
  });
  expect(await unsupported.resume()).toMatchObject({ state: "pending", reason: "originals" });
  expect(replay).not.toHaveBeenCalled();
});

it("leaves a verified issue closed on redelivery", async () => {
  const { issue, github, resume } = await scenario();
  issue.state = "closed";
  issue.state_reason = "completed";
  issue.labels.pop();
  const before = structuredClone(issue);
  expect(await resume()).toEqual({ state: "already-verified", owner });
  expect(issue).toEqual(before);
  expect(github.calls).not.toContain("download");
});

it("keeps a repair pending when the second raw replay is incomplete despite a claimed pass", async () => {
  const { resume } = await scenario();
  const replay = vi.spyOn(worker, "runQualityReplay");
  type Original = ReturnType<typeof mcpBase>;
  const passed = (input: unknown) => {
    const record = structuredClone(input as Original);
    record.executionSha = sha;
    for (const op of record.operations) for (const check of op.checks) check.status = "passed";
    return { record, cleanup: "passed", verdict: "passed" };
  };
  const cases: ((result: ReturnType<typeof passed>) => void)[] = [
    ({ record }) => record.operations.pop(),
    ({ record }) => {
      for (const op of record.operations) op.action.args = { changed: true };
    },
    ({ record }) => {
      record.executionSha = source;
    },
    ({ record }) => {
      for (const op of record.operations) op.checks = [];
    },
    ({ record }) => {
      for (const op of record.operations) for (const c of op.checks) c.status = "untested";
    },
    ({ record }) => {
      for (const op of record.operations) for (const c of op.checks) c.status = "violation";
    },
    ({ record }) => {
      record.termination = "budget_stop";
    },
    (result) => {
      result.cleanup = "failed";
    },
  ];
  for (const change of cases) {
    replay
      .mockReset()
      .mockImplementationOnce(async (input) => passed(input))
      .mockImplementationOnce(async (input) => {
        const result = passed(input);
        change(result);
        return result;
      });
    const result = await resume();
    expect(result, String(change)).toMatchObject({ state: "pending" });
    expect("results" in result && result.results?.[0]?.status).toBe("passed");
    expect(replay).toHaveBeenCalledTimes(2);
  }
  const unmeasured = await scenario((record) => {
    for (const op of record.operations) {
      op.action.checks = [];
      op.checks = [];
    }
  });
  replay.mockReset().mockImplementation(async (input) => passed(input));
  expect(await unmeasured.resume()).toMatchObject({ state: "pending", reason: "incomplete" });
});
