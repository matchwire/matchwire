import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { artifactName, hash, type ArtifactReceipt } from "@matchwire/evals/quality-artifacts";
import { newQualityRecord } from "./testing/quality-record";
import { collectDailyInventory, startSchema, consumeDailyStart } from "./testing/quality-daily";
import { dailyReservation, runSchema } from "@matchwire/evals/quality-collection";

test("paired inventory requires both authenticated publications and rejects unknown or duplicate producers", () => {
  const directory = mkdtempSync(join(tmpdir(), "daily-inventory-"));
  const now = Date.now(),
    sha = "a".repeat(40);
  const source = {
    repo: "matchwire/matchwire",
    branch: "main",
    workflow: "harness-tests.yml",
    runId: 7,
    attempt: 1,
    sha,
  };
  const records = [11, 12].map((jobId) =>
    newQualityRecord({
      sourceSha: sha,
      executionSha: sha,
      fixture: {
        version: "party-world-1",
        variant: "new",
        seed: 17,
        clock: { kind: "relative", anchor: new Date(now).toISOString(), offsetMs: 0 },
      },
      run: { id: "trial", job: `job-${jobId}`, attempt: 1 },
      runtime: { name: "test", model: null, usage: { kind: "unknown" } },
      purpose: "readback",
      untested: [],
    }),
  );
  const bytes = records.map((record, i) =>
    Buffer.from(
      JSON.stringify({
        version: 1,
        kind: "quality-evidence",
        source: { ...source, jobId: 11 + i },
        payload: {
          version: 1,
          run: { id: 7, name: "trial" },
          job: { id: 11 + i, name: `job-${11 + i}` },
          record,
        },
      }),
    ),
  );
  const receipts: ArtifactReceipt[] = bytes.map((b, i) => ({
    id: 21 + i,
    digest: hash(b),
    kind: "quality-evidence",
    source: { ...source, jobId: 11 + i },
  }));
  const artifacts = receipts.map((r, i) => ({
    id: r.id,
    name: artifactName("quality-evidence", r.source),
    size_in_bytes: bytes[i]!.length,
    expired: false,
    expires_at: new Date(now + 86400000).toISOString(),
    digest: r.digest,
    workflow_run: {
      id: 7,
      head_sha: sha,
      head_branch: "main",
      repository_id: 1,
      head_repository_id: 1,
    },
  }));
  let jobs = ["Quality daily start", "Quality daily MCP", "Quality daily UI"].map((name, i) => ({
    id: 10 + i,
    name,
    run_id: 7,
    run_attempt: 1,
    status: "completed",
    conclusion: "success",
    steps: [],
  }));
  let observed = artifacts;
  const get = (path: string): unknown => {
    if (path === "repos/matchwire/matchwire") return { id: 1 };
    if (path.includes("/jobs?")) return { total_count: jobs.length, jobs };
    if (path.includes("/artifacts?")) return { total_count: observed.length, artifacts: observed };
    if (path.includes("/artifacts/")) return artifacts.find((a) => path.endsWith(`/${a.id}`));
    return {
      id: 7,
      event: "schedule",
      status: "completed",
      conclusion: "success",
      created_at: new Date(now).toISOString(),
      updated_at: new Date(now).toISOString(),
      run_attempt: 1,
      head_sha: sha,
      head_branch: "main",
      path: ".github/workflows/harness-tests.yml",
      repository: { id: 1, full_name: source.repo },
    };
  };
  const download = (path: string) => bytes[Number(path.split("/").at(-2)) - 21]!;
  const read = (rs = receipts) => collectDailyInventory(get, download, rs, directory);
  try {
    expect(read().trials.map((t) => t.occurrence)).toEqual(records.map((r) => r.artifactId));
    jobs.push({ ...jobs[1]!, id: 14, name: "Quality daily unknown" });
    expect(() => read()).toThrow("incomplete-daily-inventory");
    jobs.pop();
    for (const name of [
      "Quality daily collection",
      "Quality daily recovery",
      "Quality diagnosis",
      "Quality writer",
      "Quality actor exploration",
    ]) {
      jobs.push({ ...jobs[1]!, id: 14, name });
      expect(read().trials).toHaveLength(2);
      jobs.pop();
    }
    expect(() => read([receipts[0]!])).toThrow();
    expect(() => read([receipts[0]!, receipts[0]!])).toThrow();
    const originalBytes = bytes[1]!,
      originalArtifact = artifacts[1]!;
    const repeatedProducer = JSON.parse(originalBytes.toString());
    repeatedProducer.source.jobId = 11;
    repeatedProducer.payload.job = { id: 11, name: "job-11" };
    repeatedProducer.payload.record.run.job = "job-11";
    bytes[1] = Buffer.from(JSON.stringify(repeatedProducer));
    const repeatedReceipt = {
      ...receipts[1]!,
      source: repeatedProducer.source,
      digest: hash(bytes[1]),
    };
    artifacts[1] = {
      ...originalArtifact,
      name: artifactName("quality-evidence", repeatedReceipt.source),
      digest: repeatedReceipt.digest,
      size_in_bytes: bytes[1].length,
    };
    // One producer has one authenticated artifact name; distinct receipts cannot impersonate it.
    expect(() => read([receipts[0]!, repeatedReceipt])).toThrow("artifact-missing-or-mismatch");
    bytes[1] = originalBytes;
    artifacts[1] = originalArtifact;

    observed = artifacts.slice(0, 1);
    expect(() => read()).toThrow();
    observed = artifacts;
    jobs = jobs.slice(0, 2);
    expect(() => read()).toThrow();
    jobs.push({ ...jobs[1]!, id: 12, name: "Quality daily unknown" });
    expect(() => read()).toThrow();
    jobs[2] = { ...jobs[2]!, name: "Quality daily UI" };
    const nativeRun = runSchema.parse(get("run"));
    const start = dailyReservation(nativeRun, [nativeRun], true);
    const startSource = { ...source, jobId: 10 };
    const startBytes = Buffer.from(
      JSON.stringify({
        version: 1,
        kind: "quality-checkpoint",
        source: startSource,
        payload: { start },
      }),
    );
    bytes.push(startBytes);
    const startReceipt: ArtifactReceipt = {
      id: 23,
      kind: "quality-checkpoint",
      source: startSource,
      digest: hash(startBytes),
    };
    artifacts.push({
      ...artifacts[0]!,
      id: 23,
      name: artifactName("quality-checkpoint", startSource),
      size_in_bytes: startBytes.length,
      digest: startReceipt.digest,
    });
    for (const [producer, jobId] of [
      ["mcp", 11],
      ["ui", 12],
    ] as const) {
      const consumed = consumeDailyStart(
        get,
        download,
        startReceipt,
        { ...source, jobId },
        producer,
        directory,
      );
      expect(consumed.trial.producer).toBe(producer);
      expect(consumed.start.version).toBe(3);
      expect(consumed.trial).toMatchObject(
        producer === "mcp"
          ? { purpose: "proposal", reason: "sole-purpose" }
          : { purpose: "chat", reason: "day-rotation" },
      );
      expect(() =>
        consumeDailyStart(
          get,
          download,
          startReceipt,
          { ...source, jobId: 10 },
          producer,
          directory,
        ),
      ).toThrow("daily-start-binding");
      expect(() =>
        consumeDailyStart(
          get,
          download,
          { ...startReceipt, digest: `sha256:${"f".repeat(64)}` },
          { ...source, jobId },
          producer,
          directory,
        ),
      ).toThrow();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("paired start schema binds the compatible MCP projection and refuses trial substitution", () => {
  const stamp = new Date().toISOString();
  const run = runSchema.parse({
    id: 1,
    run_attempt: 1,
    path: ".github/workflows/harness-tests.yml",
    event: "schedule",
    head_branch: "main",
    head_sha: "a".repeat(40),
    status: "completed",
    conclusion: "success",
    created_at: stamp,
    updated_at: stamp,
  });
  const start = startSchema.parse(dailyReservation(run, [run], true));
  if (!("trials" in start)) throw new Error("missing trials");
  expect(startSchema.safeParse({ ...start, trialId: start.trials[1].trialId }).success).toBe(false);
  expect(startSchema.safeParse({ ...start, trials: start.trials.slice(0, 1) }).success).toBe(false);
  // The catalog reservation: each row names a purpose its own producer holds, and why.
  expect(start).toMatchObject({
    version: 3,
    purpose: "proposal",
    trials: [
      { producer: "mcp", purpose: "proposal", reason: "sole-purpose" },
      { producer: "ui", purpose: "chat", reason: "day-rotation" },
    ],
  });
  const [mcp, ui] = start.trials;
  for (const invalid of [
    { ...start, trials: [ui, mcp] },
    { ...start, trials: [mcp, { ...ui, purpose: "proposal" }] },
    { ...start, trials: [{ ...mcp, purpose: "chat" }, ui] },
    { ...start, trials: [mcp, { ...ui, purpose: "onboarding" }] },
    { ...start, trials: [mcp, { ...ui, reason: "sole-purpose" }] },
    {
      ...start,
      trials: [mcp, { producer: ui.producer, trialId: ui.trialId, purpose: ui.purpose }],
    },
    { ...start, purpose: "chat" },
    { ...start, reason: "producer-specific purpose rotation" },
    { ...start, version: 4 },
  ])
    expect(startSchema.safeParse(invalid).success).toBe(false);
  expect(
    startSchema.safeParse({ ...start, trials: [mcp, { ...ui, purpose: "interview" }] }).success,
  ).toBe(true);
  // The two earlier shapes stay readable as they were written.
  const { version: _version, trials: _trials, ...flat } = start;
  const legacy = { ...flat, reason: "single eligible purpose" };
  expect(startSchema.parse(legacy)).toEqual(legacy);
  const second = {
    ...flat,
    version: 2,
    reason: "producer-specific purpose rotation",
    trials: [
      { producer: "mcp", trialId: mcp.trialId, purpose: "proposal" },
      { producer: "ui", trialId: ui.trialId, purpose: "interview" },
    ],
  };
  expect(startSchema.parse(second)).toEqual(second);
  expect(
    startSchema.safeParse({ ...second, trials: [second.trials[1], second.trials[0]] }).success,
  ).toBe(false);
});
