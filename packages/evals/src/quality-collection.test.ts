import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  collectAndSave,
  saveJson,
  DAILY_PRODUCERS,
  ORIGINAL_RETENTION_DAYS,
  originalsExpired,
  runSchema,
  savedEnvelope,
} from "./quality-collection";
import { artifactName, envelopeSchema, hash } from "./quality-artifacts";
import { dailyJobs } from "./quality-daily";
import { checkpointSchema, incremental, keyFor } from "./quality-incremental";
import { cli, MEASUREMENTS } from "./quality-signals";
import type { Get } from "./quality-snapshot";
import { z } from "zod";
const roots: string[] = [];
const root = () => {
  const path = mkdtempSync(join(tmpdir(), "quality-collection-"));
  roots.push(path);
  return path;
};
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});
const get: Get = (p) =>
  p === "repos/test/repo"
    ? { default_branch: "main", id: 1, full_name: "test/repo" }
    : { total_count: 0, workflow_runs: [] };
const instant = new Date(Date.now() - 60_000).toISOString();
// One failed scheduled run of a workflow: its listing, rows, jobs and the artifacts it lists.
function world(workflow: string, artifacts: unknown[] = []) {
  const run = {
    id: 7,
    run_attempt: 1,
    path: `.github/workflows/${workflow}`,
    event: "schedule",
    head_branch: "main",
    head_sha: "a".repeat(40),
    status: "completed",
    conclusion: "failure",
    created_at: instant,
    updated_at: instant,
  };
  const job = {
    id: 71,
    run_id: 7,
    run_attempt: 1,
    name: workflow === "eval.yml" ? "eval" : "Quality diagnosis start",
    status: "completed",
    conclusion: workflow === "eval.yml" ? "failure" : "cancelled",
    steps: [],
    started_at: instant,
    completed_at: instant,
    head_sha: run.head_sha,
    head_branch: "main",
    url: "https://api.github.com/repos/matchwire/matchwire/actions/jobs/71",
    run_url: "https://api.github.com/repos/matchwire/matchwire/actions/runs/7",
    html_url: "https://github.com/matchwire/matchwire/actions/runs/7/job/71",
    runner_id: 0,
    runner_group_id: 0,
    runner_name: "",
    runner_group_name: "",
  };
  const counts = { rows: 0, jobs: 0, direct: 0, artifacts: 0 };
  const read: Get = (path) => {
    if (path === "repos/test/repo") return { default_branch: "main", id: 1 };
    const listed = path.includes(`/${workflow}/`) && !path.includes("workflow_dispatch");
    if (path.includes("/workflows/"))
      return { total_count: listed ? 1 : 0, workflow_runs: listed ? [run] : [] };
    if (path.includes("/artifacts?")) {
      counts.artifacts++;
      return { total_count: artifacts.length, artifacts };
    }
    if (path.endsWith("/actions/jobs/71")) {
      counts.direct++;
      return job;
    }
    if (path.includes("/jobs?")) {
      counts.jobs++;
      const setup = { number: 1, name: "setup", status: "completed", conclusion: "success" };
      return {
        total_count: workflow === "eval.yml" ? 1 : 2,
        jobs: [
          job,
          ...(workflow === "eval.yml"
            ? []
            : [{ ...job, id: 72, name: "Quality daily MCP", steps: [setup] }]),
        ],
      };
    }
    if (path.endsWith("/actions/runs/7")) counts.rows++;
    return run;
  };
  return { run, read, counts, key: keyFor("test/repo", workflow, 7, 1) };
}
const unread = { rows: 0, jobs: 0, direct: 0, artifacts: 0 };
const sourceOf = (workflow: string) => ({
  repo: "test/repo",
  branch: "main",
  workflow,
  runId: 7,
  attempt: 1,
  jobId: 71,
  sha: "a".repeat(40),
});
const original = (workflow: string, body: Buffer) => ({
  id: 50,
  name: artifactName("quality-evidence", sourceOf(workflow)),
  size_in_bytes: body.length,
  expired: false,
  expires_at: new Date(Date.now() + 86400_000).toISOString(),
  digest: hash(body),
  workflow_run: {
    id: 7,
    head_sha: "a".repeat(40),
    head_branch: "main",
    repository_id: 1,
    head_repository_id: 1,
  },
});
test.each(["eval.yml", "harness-tests.yml"])(
  "natural pending refresh: %s keeps ambiguous cancelled jobs pending without proof",
  (workflow) => {
    const dir = root();
    const output = join(dir, "summary.json");
    const args = ["--repo", "test/repo", "--output", output, "--directory", join(dir, "artifacts")];
    const { read, counts, key } = world(workflow);
    // Nothing names evidence of the eval.yml run, so no read of the collector can end its
    // wait and the collection is complete; the harness batch still owes its evidence.
    const held = { workflow, runId: 7, attempt: 1, pending: ["writer", "artifact"] };
    const outcome =
      workflow === "eval.yml" ? { code: 0, blocking: [] } : { code: 1, blocking: [held] };
    expect(cli(args, read)).toMatchObject(outcome);
    const first = JSON.parse(readFileSync(output, "utf8"));
    expect(first.summary.changed).toEqual([key]);
    Object.assign(counts, { rows: 0, jobs: 0 });
    expect(cli([...args, "--checkpoint", output], read)).toMatchObject(outcome);
    const second = JSON.parse(readFileSync(output, "utf8"));
    expect(second).not.toHaveProperty("blocking");
    // A settled eval.yml entry is carried: neither call lists artifacts no receipt names,
    // and the second asks nothing of the run.
    if (workflow === "eval.yml") expect(counts).toEqual(unread);
    expect(second.checkpoint.entries[key].signal).toEqual(first.checkpoint.entries[key].signal);
    expect(second.checkpoint.entries[key].pending).toEqual(["writer", "artifact"]);
    expect(second.summary.changed).toEqual([]);
    expect(second.summary.redelivered).toEqual([key]);
    expect(second.summary.eligible).toEqual([key]);
    if (workflow === "harness-tests.yml") expect(counts.direct).toBeGreaterThan(0);
  },
);
test("an original no receipt names on eval.yml leaves the run's artifacts unlisted", () => {
  const dir = root();
  const { read, counts, key } = world("eval.yml", [original("eval.yml", Buffer.from("{}"))]);
  const collect = (checkpoint?: unknown) =>
    collectAndSave(read, () => Buffer.alloc(0), {
      repo: "test/repo",
      branch: "main",
      output: join(dir, "summary.json"),
      directory: join(dir, "artifacts"),
      checkpoint,
    }).output.checkpoint;
  const first = collect();
  expect(first.entries[key]!.pending).toEqual(expect.arrayContaining(["writer", "artifact"]));
  Object.assign(counts, unread);
  const entry = collect(first).entries[key]!;
  expect(entry.pending).toEqual(expect.arrayContaining(["writer", "artifact"]));
  expect(entry.evidence).toBeUndefined();
  expect(entry.receipt).toBeUndefined();
  expect(counts).toEqual(unread);
});
test("a receipt handed in later is acquired by a settled eval.yml entry without a reread", () => {
  const dir = root();
  const source = sourceOf("eval.yml");
  const body = Buffer.from(
    JSON.stringify({ version: 1, kind: "quality-evidence", source, payload: { synthetic: true } }),
  );
  const artifact = original("eval.yml", body);
  const { read, counts, key } = world("eval.yml", [artifact]);
  const options = {
    repo: "test/repo",
    branch: "main",
    output: join(dir, "summary.json"),
    directory: join(dir, "artifacts"),
  };
  const first = collectAndSave(read, () => body, options).output.checkpoint;
  expect(first.entries[key]!.pending).toEqual(["writer", "artifact"]);
  expect(counts.artifacts).toBe(0);
  Object.assign(counts, unread);
  const saved = collectAndSave(read, () => body, {
    ...options,
    checkpoint: first,
    evidence: [{ id: 50, digest: hash(body), kind: "quality-evidence", source }],
  }).output.checkpoint;
  const entry = saved.entries[key]!;
  // Authenticating the receipt reads its attempt's jobs once; the run itself is asked nothing.
  expect(counts).toMatchObject({ rows: 0, jobs: 1 });
  expect(counts.artifacts).toBeGreaterThan(0);
  expect(entry.pending).toEqual(["writer"]);
  expect(entry.evidence).toEqual([{ id: 50, digest: hash(body), expiresAt: artifact.expires_at }]);
  // With the reference saved, a later round without the receipt lists the artifacts as
  // before and keeps the evidence it holds.
  counts.artifacts = 0;
  const later = collectAndSave(read, () => body, { ...options, checkpoint: saved });
  expect(counts.artifacts).toBeGreaterThan(0);
  expect(later.output.checkpoint.entries[key]).toMatchObject({
    pending: ["writer"],
    evidence: entry.evidence,
  });
});
// Scheduled eval.yml runs for a collector round: run 6 succeeds, the others fail.
function evalRuns(ids: number[], created = instant) {
  const rows: Record<string, unknown>[] = ids.map((id) => ({
    ...world("eval.yml").run,
    id,
    conclusion: id === 6 ? "success" : "failure",
    created_at: created,
  }));
  const state = { requests: [] as string[], outage: false, listed: true };
  const read: Get = (path) => {
    state.requests.push(path);
    if (path.includes("/workflows/"))
      return path.includes("/eval.yml/") && state.listed
        ? { total_count: rows.length, workflow_runs: rows }
        : { total_count: 0, workflow_runs: [] };
    if (path.includes("/artifacts?")) return { total_count: 0, artifacts: [] };
    const row = rows.find((r) => path.includes(`/actions/runs/${r.id}`))!;
    if (!path.includes("/jobs?")) return row;
    if (state.outage && row.id === 8) throw new Error("outage");
    const steps = MEASUREMENTS["eval.yml"]!.map((name, i) => ({
      number: i + 1,
      name,
      status: row.status,
      conclusion: row.conclusion,
    }));
    const job = { id: Number(row.id) * 10, run_id: row.id, run_attempt: 1, name: "eval", steps };
    return { total_count: 1, jobs: [{ ...job, status: row.status, conclusion: row.conclusion }] };
  };
  const keyOf = (id: number) => keyFor("test/repo", "eval.yml", id, 1);
  return { read, state, keyOf, rows };
}
// What holds a collection open is what a later read of this collector can clear: an
// eval.yml entry nothing names as evidence waits without it, and every other wait counts.
const DAY = 86400_000;
const plain = (dir: string) => ({
  repo: "test/repo",
  branch: "main",
  output: join(dir, "summary.json"),
  directory: join(dir, "artifacts"),
});
const none = () => Buffer.alloc(0);
const waiting = ["writer", "artifact"];
const exitRule: Record<string, () => void> = {
  "a settled failure that left the window is saved unread and completes": () => {
    const { read, state, keyOf } = evalRuns([7], new Date(Date.now() - 31 * DAY).toISOString());
    const options = plain(root());
    const inside = collectAndSave(read, none, { ...options, now: Date.now() - 30 * DAY });
    expect(inside).toMatchObject({ code: 0, blocking: [] });
    const saved = inside.output.checkpoint;
    expect(saved.entries[keyOf(7)]!.pending).toEqual(waiting);
    Object.assign(state, { listed: false, requests: [] });
    const outside = collectAndSave(read, none, { ...options, checkpoint: structuredClone(saved) });
    expect(state.requests.filter((path) => path.includes("/actions/runs/"))).toEqual([]);
    expect(outside.output.checkpoint.entries[keyOf(7)]).toEqual(saved.entries[keyOf(7)]);
    expect(outside.output.summary.missing).toEqual([
      { workflow: "eval.yml", runId: 7, reason: "outside-window" },
    ]);
    expect(outside).toMatchObject({ code: 0, blocking: [] });
  },
  "a handed-in receipt whose original cannot be fetched is incomplete": () => {
    const source = sourceOf("eval.yml");
    const body = Buffer.from("{}");
    const { read, key } = world("eval.yml", [original("eval.yml", body)]);
    const options = plain(root());
    const first = collectAndSave(read, none, options);
    expect(first).toMatchObject({ code: 0, blocking: [] });
    const fetching = collectAndSave(
      read,
      () => {
        throw new Error("outage");
      },
      {
        ...options,
        checkpoint: first.output.checkpoint,
        evidence: [{ id: 50, digest: hash(body), kind: "quality-evidence", source }],
      },
    );
    expect(fetching.code).toBe(1);
    expect(fetching.output.checkpoint.entries[key]!.pending).toEqual(waiting);
    expect(fetching.blocking).toEqual([
      { workflow: "eval.yml", runId: 7, attempt: 1, pending: waiting },
    ]);
  },
  "a saved reference to an original the listing does not show is incomplete on its own": () => {
    const { read, state, keyOf } = evalRuns([7]);
    const options = plain(root());
    const saved = collectAndSave(read, none, options).output.checkpoint;
    saved.entries[keyOf(7)]!.evidence = [
      {
        id: 50,
        digest: hash(Buffer.from("{}")),
        expiresAt: new Date(Date.now() + DAY).toISOString(),
      },
    ];
    state.requests = [];
    const result = collectAndSave(read, none, { ...options, checkpoint: saved });
    // Every read answers, and the run is asked for nothing but its artifacts.
    const asked = state.requests.filter((path) => path.includes("/actions/runs/7"));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter((path) => !path.includes("/artifacts?"))).toEqual([]);
    expect(result.output.summary.missing).toEqual([]);
    expect(result.code).toBe(1);
    expect(result.blocking).toEqual([
      { workflow: "eval.yml", runId: 7, attempt: 1, pending: waiting },
    ]);
  },
  "a run still in progress is incomplete and is the one blocking row": () => {
    const { read, rows, keyOf } = evalRuns([7, 9]);
    Object.assign(rows[1]!, { status: "in_progress", conclusion: null });
    const result = collectAndSave(read, none, plain(root()));
    expect(result.output.checkpoint.entries[keyOf(7)]!.pending).toEqual(waiting);
    expect(result.code).toBe(1);
    expect(result.blocking).toEqual([
      { workflow: "eval.yml", runId: 9, attempt: 1, pending: ["run", "artifact"] },
    ]);
  },
  "a reread that fails leaves the snapshot pending and is incomplete": () => {
    const { read, state, rows, keyOf } = evalRuns([8]);
    const options = plain(root());
    const first = collectAndSave(read, none, options);
    expect(first).toMatchObject({ code: 0, blocking: [] });
    rows[0]!.updated_at = new Date().toISOString();
    state.outage = true;
    const reread = collectAndSave(read, none, {
      ...options,
      checkpoint: first.output.checkpoint,
    });
    expect(reread.code).toBe(1);
    expect(reread.output.checkpoint.entries[keyOf(8)]!.pending).toEqual([...waiting, "snapshot"]);
    expect(reread.blocking).toEqual([
      { workflow: "eval.yml", runId: 8, attempt: 1, pending: [...waiting, "snapshot"] },
    ]);
  },
  "a writer's receipt alone acknowledges nothing and the entry keeps waiting": () => {
    const { read, keyOf } = evalRuns([7]);
    const options = plain(root());
    const first = collectAndSave(read, none, options).output.checkpoint;
    const receipt = { key: keyOf(7), processed: "issue:1", durableEvidence: "original:1" };
    const result = collectAndSave(read, none, {
      ...options,
      checkpoint: first,
      receipts: [receipt],
    });
    expect(result.output.checkpoint.entries[keyOf(7)]!.receipt).toBeUndefined();
    expect(result.output.checkpoint.entries[keyOf(7)]!.pending).toEqual(waiting);
    expect(result).toMatchObject({ code: 0, blocking: [] });
  },
};
test.each(Object.entries(exitRule))("exit code: %s", (_name, scenario) => scenario());
test("A2/A3: CLI saves one collector envelope and reloads its checkpoint; malformed and missing checkpoints rescan", () => {
  const dir = root();
  const output = join(dir, "summary.json");
  const base = ["--repo", "test/repo", "--output", output, "--directory", join(dir, "artifacts")];
  expect(cli(base, get).code).toBe(0);
  const first = JSON.parse(readFileSync(output, "utf8"));
  expect(first.summary.reconcileKeys).toBe(true);
  expect(cli([...base, "--checkpoint", output], get).code).toBe(0);
  expect(JSON.parse(readFileSync(output, "utf8")).summary.reconcileKeys).toBe(false);
  saveJson(output, { broken: true });
  expect(cli([...base, "--checkpoint", output], get).code).toBe(0);
  expect(JSON.parse(readFileSync(output, "utf8")).summary.reconcileKeys).toBe(true);
  expect(cli([...base, "--checkpoint", join(dir, "absent")], get).code).toBe(0);
  for (const args of [
    ["--unknown", "x"],
    ["--repo"],
    ["--run", "-1"],
    ["--repo", "x/y/z"],
    ["--repo", "a/b", "--repo", "c/d"],
  ])
    expect(cli(args, get).code).toBe(2);
});
test("A2: partial API data persists at exit1 and save failure is not success", () => {
  const dir = root();
  const output = join(dir, "summary.json");
  const partial = collectAndSave(
    () => {
      throw new Error("private response");
    },
    () => Buffer.alloc(0),
    { repo: "test/repo", branch: "main", output, directory: join(dir, "evidence") },
  );
  expect(partial.code).toBe(1);
  expect(JSON.parse(readFileSync(output, "utf8")).summary.ranges[0].complete).toBe(false);
  expect(readFileSync(output, "utf8")).not.toContain("private response");
  expect(() => saveJson(dir, partial.output)).toThrow();
});
test("A2/A3: inaccessible checkpoint selects a full-window rescan through the same collector", () => {
  const dir = root();
  const result = collectAndSave(
    get,
    () => {
      throw new Error("not available");
    },
    {
      repo: "test/repo",
      branch: "main",
      output: join(dir, "result"),
      directory: dir,
      restore: {
        id: 1,
        digest: `sha256:${"a".repeat(64)}`,
        kind: "quality-checkpoint",
        source: {
          repo: "test/repo",
          branch: "main",
          workflow: "harness-tests.yml",
          runId: 7,
          attempt: 1,
          jobId: 9,
          sha: "a".repeat(40),
        },
      },
    },
  );
  expect(result.code).toBe(1);
  expect(result.output.restoration).toBe("unavailable");
  expect(result.output.summary.reconcileKeys).toBe(true);
  expect(result.output.summary.ranges).toHaveLength(3);
});
test("C5/A2: explicit run API outage persists the previous pending checkpoint", () => {
  const dir = root();
  const output = join(dir, "result");
  const previous = incremental(get, { repo: "test/repo", branch: "main" }).checkpoint;
  const result = collectAndSave(
    () => {
      throw new Error("private API outage");
    },
    () => Buffer.alloc(0),
    { repo: "test/repo", branch: "main", runId: 7, checkpoint: previous, output, directory: dir },
  );
  expect(result.code).toBe(1);
  expect(JSON.parse(readFileSync(output, "utf8")).checkpoint).toBeDefined();
  expect(result.output.summary.missing.some((m) => m.runId === 7)).toBe(true);
});

test("capacity: oversized checkpoint load and output preserve the previous checkpoint and report incomplete", () => {
  const dir = root();
  const output = join(dir, "summary.json");
  const base = ["--repo", "test/repo", "--output", output, "--directory", join(dir, "artifacts")];
  expect(cli(base, get).code).toBe(0);
  const previous = readFileSync(output);
  const limited = [...base, "--max-document-bytes", "64"];
  expect(cli([...limited, "--checkpoint", output], get)).toEqual({
    code: 1,
    output: { error: "storage-capacity-exceeded", incomplete: true },
  });
  expect(readFileSync(output)).toEqual(previous);
  expect(cli(limited, get).code).toBe(1);
  expect(readFileSync(output)).toEqual(previous);
});

test.each([
  ["every producer ended before the retention", [-8, -9], true],
  ["one producer ended inside the retention", [-8, -6], false],
  ["a producer that ended exactly at the boundary", [-ORIGINAL_RETENTION_DAYS], false],
  ["a producer without a completion time", [undefined], false],
  ["no producer at all", [], false],
] as const)("an attempt's originals are past retention only when %s", (_name, days, expired) => {
  const now = Date.parse("2026-11-05T00:00:00Z");
  const [mcp = "", ui = ""] = DAILY_PRODUCERS;
  const job = (
    name: string,
    day: number | undefined,
    conclusion: "success" | "skipped" = "success",
  ) => ({
    id: 1,
    run_id: 1,
    run_attempt: 1,
    name,
    status: "completed" as const,
    conclusion,
    started_at: null,
    completed_at: day === undefined ? null : new Date(now + day * 86400_000).toISOString(),
    steps: [],
  });
  const jobs = [
    // A skipped producer and a nonproducer never decide the attempt's originals.
    job(ui, -1, "skipped"),
    job("Quality writer", -1),
    ...days.map((day) => job(mcp, day)),
  ];
  expect(originalsExpired(jobs, now)).toBe(expired);
});

test.each(["unproduced", "retained"] as const)(
  "C2: a lost original's pending evidence is reported on its own row: %s",
  (variant) => {
    const dir = root();
    const now = Date.now();
    const { run, read, counts, key } = world("harness-tests.yml");
    const parsed = runSchema.parse(run);
    // Saved rows keep only their non-success steps.
    const ended = new Date(now - 86400_000).toISOString();
    const jobs = dailyJobs(read, 7, 1).map((job) => ({
      ...job,
      started_at: ended,
      completed_at: ended,
      steps: job.steps.filter((step) => step.conclusion !== "success"),
    }));
    const digest = `sha256:${"a".repeat(64)}`;
    const evidence = { id: 50, digest, expiresAt: new Date(now + 86400_000).toISOString() };
    const checkpoint = {
      version: 1,
      repo: "test/repo",
      branch: "main",
      observedAt: instant,
      entries: {
        [key]: {
          workflow: "harness-tests.yml",
          runId: 7,
          attempt: 1,
          updatedAt: run.updated_at,
          pending: ["writer", "artifact"],
          signal: {
            workflow: "harness-tests.yml",
            key,
            state: "cancelled",
            stale: false,
            run: parsed,
            jobs,
          },
          publications: [],
          ...(variant === "retained" ? { evidence: [evidence] } : {}),
        },
      },
    };
    Object.assign(counts, unread);
    // The sweep hands the evidence it was given; none names this attempt.
    const result = collectAndSave(read, () => Buffer.alloc(0), {
      repo: "test/repo",
      branch: "main",
      now,
      output: join(dir, "summary.json"),
      directory: join(dir, "artifacts"),
      checkpoint,
      evidence: [],
    });
    const entry = result.output.checkpoint.entries[key]!;
    // The record stays on the entry whatever the loss; only its verdict and its row differ.
    expect(entry.pending).toContain("artifact");
    if (variant === "retained") {
      expect(result.code).toBe(1);
      expect(result.output.originalLost).toEqual([]);
      return;
    }
    expect(result.code).toBe(0);
    expect(result.output.originalLost).toEqual([{ runId: 7, attempt: 1, cause: "unproduced" }]);
    // An unproduced attempt is decided by its complete artifact listing.
    expect(counts.artifacts).toBeGreaterThan(0);
  },
);

// Two rounds of a recovery: the isolated acquisition of one run's evidence, then the same
// checkpoint with the download cut.
function recoveryRounds(dir: string) {
  const workflow = "harness-tests.yml";
  const source = sourceOf(workflow);
  const body = Buffer.from(
    JSON.stringify({ version: 1, kind: "quality-evidence", source, payload: { synthetic: true } }),
  );
  const { run, read, key } = world(workflow, [original(workflow, body)]);
  const receipt = { id: 50, digest: hash(body), kind: "quality-evidence" as const, source };
  const options = {
    repo: "test/repo",
    branch: "main",
    runId: 7,
    evidence: [receipt],
    output: join(dir, "summary.json"),
    directory: join(dir, "evidence"),
  };
  const acquired = collectAndSave(read, () => body, options);
  // The run row has moved since the first round while its attempt row reads the same:
  // the entry is reread, not carried.
  const moved: Get = (path) =>
    path.endsWith("/actions/runs/7")
      ? { ...run, updated_at: new Date().toISOString() }
      : read(path);
  const interrupted = collectAndSave(
    moved,
    () => {
      throw new Error("controlled-download-interruption");
    },
    { ...options, checkpoint: acquired.output.checkpoint, directory: join(dir, "interrupted") },
  );
  return { source, receipt, key, acquired, interrupted };
}
test("the recovery job's checkpoint is wrapped in the form its file holds", () => {
  const dir = root();
  const { source, receipt, key, acquired, interrupted } = recoveryRounds(dir);
  expect(acquired.output.checkpoint.entries[key]!.evidence).toEqual([
    expect.objectContaining({ id: receipt.id }),
  ]);
  expect(interrupted.code).toBe(1);
  const entry = interrupted.output.checkpoint.entries[key]!;
  // The input this test is about: both keys present, both holding undefined.
  for (const name of ["receipt", "publications"] as const) {
    expect(Object.hasOwn(entry, name)).toBe(true);
    expect(entry[name]).toBeUndefined();
  }
  const payload = {
    ...interrupted.output,
    proof: {
      source: receipt,
      restoredFrom: null,
      recoveredKey: key,
      interruptedPending: entry.pending,
    },
  };
  const saved = savedEnvelope(source, payload);
  const wrapped = z
    .object({
      checkpoint: z.object({ entries: z.record(z.string(), z.record(z.string(), z.unknown())) }),
    })
    .parse(saved.payload).checkpoint.entries[key]!;
  expect(Object.hasOwn(wrapped, "receipt")).toBe(false);
  expect(Object.hasOwn(wrapped, "publications")).toBe(false);
  const file = join(dir, artifactName(saved.kind, source));
  saveJson(file, saved);
  const reread = envelopeSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  expect(reread).toEqual(saved);
  const checkpoint = checkpointSchema.parse(
    z.object({ checkpoint: z.unknown() }).parse(reread.payload).checkpoint,
  );
  expect(checkpoint.entries[key]!.pending).toEqual(entry.pending);
});
test("a payload already in its saved form is wrapped as it was", () => {
  const dir = root();
  const { source, interrupted } = recoveryRounds(dir);
  const payload: unknown = JSON.parse(JSON.stringify(interrupted.output));
  expect(savedEnvelope(source, payload)).toEqual(
    envelopeSchema.parse({ version: 1, kind: "quality-checkpoint", source, payload }),
  );
});
test("a payload with no saved form is refused", () => {
  const source = sourceOf("harness-tests.yml");
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  expect(() => savedEnvelope(source, undefined)).toThrow(SyntaxError);
  for (const payload of [{ count: 1n }, loop])
    expect(() => savedEnvelope(source, payload)).toThrow(TypeError);
});
