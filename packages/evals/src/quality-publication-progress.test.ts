import { expect, test } from "vitest";
import { checkpointSchema, keyFor, type Checkpoint } from "./quality-incremental";
import { runSchema, jobSchema, type Get } from "./quality-snapshot";
import { httpDailyPublications } from "./quality-daily";
import { artifactReceiptSchema } from "./quality-outcomes";

const repo = "matchwire/matchwire",
  now = Date.now(),
  workflow = "harness-tests.yml";
const run = runSchema.parse({
  id: 7,
  run_attempt: 1,
  path: `.github/workflows/${workflow}`,
  event: "workflow_dispatch",
  head_branch: "main",
  head_sha: "a".repeat(40),
  status: "completed",
  conclusion: "success",
  created_at: new Date(now - 40 * 86400000).toISOString(),
  updated_at: new Date(now).toISOString(),
});
const job = jobSchema.parse({
  id: 10,
  run_id: 7,
  run_attempt: 1,
  name: "Quality daily recovery",
  status: "completed",
  conclusion: "success",
  steps: [{ number: 1, name: "Record daily receipt", status: "completed", conclusion: "success" }],
});
const receipt = artifactReceiptSchema.parse({
  kind: "quality-checkpoint",
  id: 20,
  digest: `sha256:${"b".repeat(64)}`,
  source: { repo, branch: "main", workflow, runId: 7, attempt: 1, jobId: 10, sha: run.head_sha },
});
const key = keyFor(repo, workflow, 7, 1);
const get: Get = (path) =>
  path.includes("/workflows/")
    ? { total_count: 0, workflow_runs: [] }
    : path.includes("/jobs?")
      ? { total_count: 1, jobs: [job] }
      : run;
const checkpoint = (): Checkpoint =>
  structuredClone({
    version: 1,
    repo,
    branch: "main",
    observedAt: new Date(now).toISOString(),
    entries: {
      [key]: {
        workflow,
        runId: 7,
        attempt: 1,
        updatedAt: run.updated_at,
        pending: [],
        signal: {
          workflow,
          state: "skipped",
          stale: false,
          reason: "not-daily",
          run,
          key,
          jobs: [{ ...job, steps: [] }],
        },
        publications: [{ jobId: job.id, receipt }],
      },
    },
  });

test("C1: optional coverage keeps unknown, observed-empty and a partial job mapping distinct", () => {
  const value = checkpoint();
  for (const publications of [undefined, [], [{ jobId: job.id, receipt }]]) {
    value.entries[key]!.publications = publications;
    expect(
      checkpointSchema.parse(JSON.parse(JSON.stringify(value))).entries[key]!.publications,
    ).toEqual(publications);
  }
});
test.each([
  "duplicate",
  "job",
  "run",
  "attempt",
  "sha",
  "branch",
  "repo",
  "workflow",
  "member",
  "signal",
  "signal-workflow",
  "key",
  "same-attempt-owner",
  "extra",
])("C1: saved publication rejects contradictory %s binding", (kind) => {
  const value = checkpoint(),
    entry = value.entries[key]!,
    p = entry.publications![0]!;
  if (kind === "duplicate") entry.publications!.push(structuredClone(p));
  else if (kind === "job") p.jobId = 0;
  else if (kind === "member") p.jobId = 99;
  else if (kind === "signal") entry.signal = undefined;
  else if (kind === "signal-workflow") entry.signal!.workflow = "other.yml";
  else if (kind === "key") entry.signal!.key = "other";
  else if (kind === "same-attempt-owner") p.receipt.source.jobId = 99;
  else if (kind === "extra") Object.assign(p.receipt, { complete: true });
  else if (kind === "run") p.receipt.source.runId = 99;
  else if (kind === "attempt") p.receipt.source.attempt = 2;
  else if (kind === "sha") p.receipt.source.sha = "c".repeat(40);
  else if (kind === "branch") p.receipt.source.branch = "other";
  else if (kind === "repo") p.receipt.source.repo = "other/repo";
  else p.receipt.source.workflow = "other.yml";
  expect(checkpointSchema.safeParse(value).success).toBe(false);
});
test("C1: copied publication keeps enumerated job identity distinct from its source", () => {
  const value = checkpoint(),
    entry = value.entries[key]!;
  delete value.entries[key];
  const copyKey = keyFor(repo, workflow, 7, 2);
  value.entries[copyKey] = entry;
  entry.attempt = 2;
  entry.signal!.key = copyKey;
  entry.signal!.run!.run_attempt = 2;
  entry.signal!.jobs![0]!.run_attempt = 2;
  entry.signal!.jobs![0]!.id = 11;
  entry.publications![0]!.jobId = 11;
  expect(checkpointSchema.parse(value).entries[copyKey]!.publications![0]).toEqual({
    jobId: 11,
    receipt,
  });
});
test("owned log is released before dependent reads without an observation cache", async () => {
  let held = false,
    releases = 0;
  const read: Get = (path) => {
    expect(held).toBe(false);
    return get(path);
  };
  const request = async (input: string | URL) => {
    expect(held).toBe(false);
    held = true;
    return {
      status: String(input).startsWith("https://api.github.com/") ? 302 : 200,
      headers: new Headers({ location: "https://fixture.invalid/log" }),
      body: Buffer.from(JSON.stringify({ dailyReceipt: 1, receipt })),
      release: () => {
        expect(held).toBe(true);
        held = false;
        releases++;
      },
    };
  };
  const publications = await httpDailyPublications(
    read,
    "synthetic",
    7,
    1,
    "main",
    undefined,
    undefined,
    request,
  );
  expect(publications).toEqual([{ job, receipt }]);
  expect(held).toBe(false);
  expect(releases).toBe(2);
});
