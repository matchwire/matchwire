import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactName, hash } from "./quality-artifacts";
import { restoreAdmission } from "./quality-daily-admission";
import { expect, test } from "vitest";
import {
  admissionListing,
  classifyAdmission,
  dailyAdmissionSchema,
  admissionReceipt,
} from "./quality-daily-admission";
import { dailyReservation, dailyRuns, dailyReceipts } from "./quality-daily";
import type { Source } from "./quality-artifacts";

const now = Date.UTC(2020, 1, 1),
  sha = "a".repeat(40);
const source: Source = {
  repo: "matchwire/matchwire",
  branch: "main",
  workflow: "harness-tests.yml",
  runId: 1,
  attempt: 1,
  jobId: 10,
  sha,
};
const run = (id: number) => ({
  id,
  run_attempt: 1,
  path: ".github/workflows/harness-tests.yml",
  event: "workflow_dispatch",
  head_branch: "main",
  head_sha: sha,
  status: "completed",
  conclusion: "success",
  created_at: new Date(now - id * 86400000).toISOString(),
  updated_at: new Date(now - 1000).toISOString(),
});
const job = (id: number) => ({
  id: id * 10,
  run_id: id,
  run_attempt: 1,
  name: "Quality daily MCP",
  status: "completed",
  conclusion: "success",
  steps: [
    {
      number: 1,
      name: "Record daily admission receipt",
      status: "completed",
      conclusion: "success",
    },
  ],
});
function fixture(n = 10) {
  const runs = Array.from({ length: n }, (_, i) => run(i + 1));
  const jobs = new Map(runs.map((r) => [r.id, [job(r.id)]]));
  const paths: string[] = [];
  const get = (path: string) => {
    paths.push(path);
    if (path.includes("/workflows/"))
      return {
        total_count: path.includes("event=schedule") ? 0 : runs.length,
        workflow_runs: path.includes("event=schedule") ? [] : runs,
      };
    const id = Number(path.split("/runs/")[1]?.split("/")[0]);
    if (path.includes("/jobs?")) return { total_count: jobs.get(id)!.length, jobs: jobs.get(id) };
    return runs.find((r) => r.id === id);
  };
  return { runs, jobs, paths, get };
}
test.each([1, 10, 100])(
  "B1/B3: cold and authenticated warm classification reproduce reservation n=%s",
  (n) => {
    const f = fixture(n),
      listed = admissionListing(f.get, source, now);
    const cold = classifyAdmission(f.get, listed);
    expect(cold.complete).toBe(true);
    const serialized = JSON.parse(JSON.stringify(cold.checkpoint));
    f.paths.length = 0;
    const warm = classifyAdmission(
      f.get,
      admissionListing(f.get, source, now),
      dailyAdmissionSchema.parse(serialized),
    );
    expect(warm.selected).toEqual(cold.selected);
    expect(f.paths.every((p) => p.includes("/workflows/"))).toBe(true);
    const legacy = dailyRuns(f.get, "main", false, false, now, true);
    expect(warm.selected).toEqual(legacy);
    const { trialId: _id, ...expected } = dailyReservation(legacy[0]!, legacy);
    expect(dailyReservation(warm.selected[0]!, warm.selected)).toMatchObject(expected);
  },
);
test.each(["run_attempt", "head_sha", "updated_at", "status", "conclusion", "new", "pending"])(
  "B2: reclassify %s",
  (change) => {
    const f = fixture(),
      prior = classifyAdmission(f.get, admissionListing(f.get, source, now)).checkpoint;
    if (change === "new") {
      f.runs.push(run(11));
      f.jobs.set(11, [job(11)]);
    } else if (change === "pending") prior.entries[0]!.jobs![0]!.status = "in_progress";
    else
      Object.assign(f.runs[0]!, {
        [change]: (
          {
            run_attempt: 2,
            head_sha: "b".repeat(40),
            updated_at: new Date(now).toISOString(),
            status: "in_progress",
            conclusion: "failure",
          } as Record<string, unknown>
        )[change],
      });
    f.paths.length = 0;
    classifyAdmission(f.get, admissionListing(f.get, source, now), prior);
    expect(f.paths.filter((p) => p.includes("/jobs?"))).toHaveLength(1);
  },
);
test("B1/B2: unknown evidence and missing runs cannot shrink history into permission", () => {
  const f = fixture(),
    prior = classifyAdmission(f.get, admissionListing(f.get, source, now)).checkpoint;
  f.runs.pop();
  const result = classifyAdmission(f.get, admissionListing(f.get, source, now), prior);
  expect(result.complete).toBe(false);
  expect(result.checkpoint.missing).toEqual([10]);
  expect(
    classifyAdmission(f.get, admissionListing(f.get, source, now), result.checkpoint).complete,
  ).toBe(false);
  expect(dailyAdmissionSchema.safeParse({ ...prior, complete: true }).success).toBe(false);
  expect(
    dailyAdmissionSchema.safeParse({ ...prior, entries: [...prior.entries, prior.entries[0]] })
      .success,
  ).toBe(false);
  expect(
    dailyAdmissionSchema.safeParse({ ...prior, source: { ...source, branch: "other" } }).success,
  ).toBe(false);
});
function joblessFixture(fault?: "queued" | "in_progress" | "read-failed" | "count") {
  const f = fixture(3);
  const schedule = [4, 5].map((id) => ({
    ...run(id),
    event: "schedule",
    conclusion: "cancelled" as string | null,
  }));
  if (fault === "queued" || fault === "in_progress")
    Object.assign(schedule[0]!, { status: fault, conclusion: null });
  const get = (path: string) => {
    if (path.includes("/workflows/") && path.includes("event=schedule")) {
      f.paths.push(path);
      return { total_count: schedule.length, workflow_runs: schedule };
    }
    const id = Number(path.split("/runs/")[1]?.split("/")[0]);
    if (path.includes("/jobs?") && schedule.some((r) => r.id === id)) {
      f.paths.push(path);
      if (fault === "read-failed" && id === 4) throw new Error("read-failed");
      return { total_count: fault === "count" && id === 4 ? 1 : 0, jobs: [] };
    }
    return f.get(path);
  };
  return { ...f, schedule, get };
}
test("a finished run that never created a job is classified, not daily, cold and warm", () => {
  const f = joblessFixture();
  const cold = classifyAdmission(f.get, admissionListing(f.get, source, now));
  expect(cold.complete).toBe(true);
  expect(cold.selected.map((r) => r.id)).toEqual([1, 2, 3]);
  const jobless = cold.checkpoint.entries.filter((e) => e.run.event === "schedule");
  expect(jobless.map((e) => [e.run.id, e.jobs])).toEqual([
    [4, []],
    [5, []],
  ]);
  const prior = dailyAdmissionSchema.parse(JSON.parse(JSON.stringify(cold.checkpoint)));
  const warm = classifyAdmission(f.get, admissionListing(f.get, source, now), prior);
  expect(warm.complete).toBe(true);
  expect(warm.selected).toEqual(cold.selected);
  expect(warm.checkpoint.entries.filter((e) => e.run.event === "schedule")).toEqual(jobless);
});
test.each(["queued", "in_progress", "read-failed", "count"] as const)(
  "a jobless run leaves classification incomplete when %s",
  (fault) => {
    const f = joblessFixture(fault);
    const cold = classifyAdmission(f.get, admissionListing(f.get, source, now));
    expect(cold.complete).toBe(false);
    const warm = classifyAdmission(
      f.get,
      admissionListing(f.get, source, now),
      dailyAdmissionSchema.parse(JSON.parse(JSON.stringify(cold.checkpoint))),
    );
    expect(warm.complete).toBe(false);
  },
);
test("B6: independent marker, exact source and unique receipt; ordinary publication ignores it", () => {
  const receipt = {
    id: 42,
    digest: `sha256:${"b".repeat(64)}`,
    source,
    kind: "quality-checkpoint",
  };
  const body = Buffer.from(JSON.stringify({ dailyAdmissionReceipt: 1, receipt }));
  expect(admissionReceipt(body, source)).toEqual(receipt);
  expect(() => admissionReceipt(Buffer.concat([body, Buffer.from("\n"), body]), source)).toThrow();
  expect(() => admissionReceipt(body, { ...source, attempt: 2 })).toThrow();
  expect(() =>
    admissionReceipt(Buffer.from(JSON.stringify({ dailyReceipt: 1, receipt })), source),
  ).toThrow();
  const f = fixture(1);
  expect(dailyReceipts(f.get, () => body, 1, 1, "main")).toEqual([]);
});

const v1Start = {
  start: true,
  day: "2026-01-10",
  selection: "recently-changed",
  purpose: "proposal",
  reason: "single eligible purpose",
  trialId: "00000000-0000-4000-8000-000000000001",
  limits: { responses: 30, toolCalls: 100, milliseconds: 1800000 },
};
const v2Start = {
  ...v1Start,
  version: 2,
  reason: "producer-specific purpose rotation",
  trials: [
    { producer: "mcp", trialId: v1Start.trialId, purpose: "proposal" },
    { producer: "ui", trialId: "00000000-0000-4000-8000-000000000002", purpose: "interview" },
  ],
};
const carriedPayloads: Record<string, { start?: unknown; explored?: unknown }> = {
  "v2-start": { start: v2Start },
  carried: {
    start: v2Start,
    explored: { chat: { sha: "d".repeat(40), day: "2026-01-08", runId: 3 } },
  },
  "malformed-explored": { start: v2Start, explored: { chat: { day: "2026-01-08" } } },
};
test.each(
  [false, true].flatMap((paired) =>
    [
      "valid",
      "digest",
      "expired",
      "absent",
      "wrong-job",
      "failed-step",
      "copy",
      "duplicate",
      "wrong-envelope",
      "old-payload",
      "v2-start",
      "carried",
      "malformed-explored",
    ].map((fault) => ({ paired, fault })),
  ),
)("B6: authenticated restore $fault paired=$paired", async ({ fault, paired }) => {
  const f = fixture(1),
    fresh = admissionListing(f.get, source, now);
  const checkpoint = classifyAdmission(f.get, structuredClone(fresh)).checkpoint;
  const envelope = {
    version: 1,
    kind: "quality-checkpoint" as const,
    source: fault === "wrong-envelope" ? { ...source, jobId: 99 } : source,
    payload:
      fault === "old-payload"
        ? { start: false }
        : { dailyAdmission: checkpoint, ...(carriedPayloads[fault] ?? {}) },
  };
  const bytes = Buffer.from(JSON.stringify(envelope)),
    digest = hash(bytes);
  const receipt = {
    id: 42,
    digest,
    kind: envelope.kind,
    source: fault === "copy" ? { ...source, attempt: 2 } : source,
  };
  const artifact = {
    id: 42,
    name: artifactName(envelope.kind, source),
    size_in_bytes: bytes.length,
    expired: fault === "expired",
    expires_at: new Date(now + 86400000).toISOString(),
    digest: fault === "digest" ? `sha256:${"c".repeat(64)}` : digest,
    workflow_run: {
      id: 1,
      head_sha: sha,
      head_branch: "main",
      repository_id: 1,
      head_repository_id: 1,
    },
  };
  const get = (path: string) => {
    if (path === "repos/matchwire/matchwire") return { id: 1 };
    if (path.includes("/artifacts?"))
      return {
        total_count: fault === "absent" ? 0 : 1,
        artifacts: fault === "absent" ? [] : [artifact],
      };
    if (path.includes("/jobs?"))
      return {
        total_count: paired ? 2 : 1,
        jobs: [
          {
            ...job(1),
            name:
              fault === "wrong-job"
                ? "other"
                : paired
                  ? "Quality daily start"
                  : "Quality daily MCP",
            steps: [
              {
                number: 1,
                name: "Record daily admission receipt",
                status: "completed",
                conclusion: fault === "failed-step" ? "failure" : "success",
              },
            ],
          },
          ...(paired ? [{ ...job(1), id: 11 }] : []),
        ],
      };
    return f.get(path);
  };
  const directory = mkdtempSync(join(tmpdir(), "admission-restore-"));
  try {
    const marker = JSON.stringify({ dailyAdmissionReceipt: 1, receipt });
    const restored = await restoreAdmission(
      get,
      async (path) =>
        path.endsWith("/zip")
          ? bytes
          : Buffer.from(fault === "duplicate" ? `${marker}\n${marker}` : marker),
      fresh,
      directory,
      now,
    );
    // The older shapes seed each purpose's last reservation; none of them stops the restore.
    const stamp = { sha, day: "2026-01-10", runId: 1 };
    const explored: Record<string, unknown> = {
      valid: {},
      "v2-start": { proposal: stamp, interview: stamp },
      carried: carriedPayloads.carried?.explored,
      "malformed-explored": { proposal: stamp, interview: stamp },
    };
    expect(restored).toEqual(
      fault in explored ? { dailyAdmission: checkpoint, explored: explored[fault] } : undefined,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

function missingRecovery() {
  const f = fixture(4);
  const recovery = f.runs[3]!;
  recovery.run_attempt = 2;
  f.jobs.set(4, [
    { ...job(4), name: "Quality daily start", conclusion: "skipped" },
    { ...job(4), id: 41, name: "Quality daily recovery", conclusion: "failure" },
    { ...job(4), id: 42, name: "Quality daily MCP", conclusion: "skipped" },
    { ...job(4), id: 44, name: "Quality diagnosis start", conclusion: "failure" },
  ]);
  const before = classifyAdmission(
    f.get,
    admissionListing(f.get, { ...source, runId: 2, jobId: 20 }, now),
  );
  f.runs.pop();
  const listing = () => admissionListing(f.get, source, now);
  const latest = classifyAdmission(f.get, listing()).checkpoint;
  latest.missing = [recovery.id];
  return { ...f, before, recovery, listing, latest };
}

type Checkpoint = ReturnType<typeof classifyAdmission>["checkpoint"];
async function replay(
  f: ReturnType<typeof missingRecovery>,
  checkpoints: Checkpoint[],
  fault?: string,
) {
  const payloads = new Map(
    checkpoints.map((dailyAdmission) => {
      const src = dailyAdmission.source;
      const id = src.runId;
      const bytes = Buffer.from(
        JSON.stringify({
          version: 1,
          kind: "quality-checkpoint",
          source: src,
          payload: {
            dailyAdmission,
            ...(id === 1 ? carriedPayloads.carried : carriedPayloads["v2-start"]),
          },
        }),
      );
      const receipt = { id, digest: hash(bytes), source: src, kind: "quality-checkpoint" as const };
      const artifact = {
        id,
        name: artifactName(receipt.kind, src),
        size_in_bytes: bytes.length,
        expired: id === 2 && fault === "expired",
        expires_at: new Date(now + 86400000).toISOString(),
        digest: id === 2 && fault === "digest" ? `sha256:${"c".repeat(64)}` : receipt.digest,
        workflow_run: {
          id,
          head_sha: sha,
          head_branch: "main",
          repository_id: 1,
          head_repository_id: 1,
        },
      };
      return [id, { bytes, receipt, artifact }] as const;
    }),
  );
  const get = (path: string) => {
    if (path === "repos/matchwire/matchwire") return { id: 1 };
    if (path.includes("/artifacts?")) {
      const id = Number(path.split("/runs/")[1]?.split("/")[0]);
      return { total_count: 1, artifacts: [payloads.get(id)!.artifact] };
    }
    if (path.includes("/runs/2/") && fault === "request-budget") throw new Error("request-budget");
    return f.get(path);
  };
  const requests: number[] = [];
  const download = async (path: string) => {
    const id = Number(path.split("/").at(-2));
    if (path.endsWith("/zip")) return payloads.get(id)!.bytes;
    const runId = id / 10;
    requests.push(runId);
    const receipt = payloads.get(runId)!.receipt;
    return Buffer.from(JSON.stringify({ dailyAdmissionReceipt: 1, receipt }));
  };
  const directory = mkdtempSync(join(tmpdir(), "admission-missing-"));
  try {
    const fresh = f.listing();
    const restored = await restoreAdmission(get, download, fresh, directory, now);
    return { ...classifyAdmission(get, fresh, restored?.dailyAdmission), restored, requests };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("a missing recovery keeps its evidence and the newest purpose history across authenticated starts", async () => {
  const f = missingRecovery();
  const first = classifyAdmission(f.get, f.listing(), f.before.checkpoint);
  const repaired = await replay(f, [f.latest, f.before.checkpoint]);
  const carried = await replay(f, [repaired.checkpoint]);
  const proof = { source: f.before.checkpoint.source, entry: f.before.checkpoint.entries.at(-1) };
  expect(repaired.requests).toEqual([1, 2]);
  expect(carried.requests).toEqual([1]);
  for (const start of [repaired, carried])
    expect(start.restored?.explored).toEqual(carriedPayloads.carried?.explored);
  for (const result of [first, repaired, carried]) {
    expect(result.complete).toBe(true);
    expect(result.selected).toEqual(f.before.selected);
    expect(result.checkpoint.missing).toEqual([4]);
    expect(result.checkpoint.missingEvidence).toEqual([proof]);
  }
  const current = carried.selected[0]!;
  expect(dailyReservation(current, carried.selected).start).toBe(true);
  expect(dailyReservation({ ...current, run_attempt: 2 }, carried.selected).start).toBe(false);
  expect(dailyReservation({ ...current, id: 5 }, carried.selected).start).toBe(false);
});

test.each(["expired", "digest", "request-budget", "unbound", "contradiction", "other-missing"])(
  "a missing ID never inherits permission from older history after %s",
  async (fault) => {
    const f = missingRecovery();
    const older = structuredClone(f.before.checkpoint);
    older.source = { ...source, runId: 3, jobId: 30 };
    const jobs = f.before.checkpoint.entries.at(-1)!.jobs!;
    if (fault === "unbound") jobs[0]!.run_attempt = 2;
    if (fault === "contradiction") jobs[0]!.conclusion = "success";
    if (fault === "other-missing") f.latest.missing.push(5);
    const result = await replay(f, [f.latest, f.before.checkpoint, older], fault);
    expect(result.complete).toBe(false);
    expect(result.checkpoint.missing).toEqual(f.latest.missing);
    expect(result.restored?.explored).toEqual(carriedPayloads.carried?.explored);
    if (fault === "contradiction")
      expect((await replay(f, [result.checkpoint, older])).complete).toBe(false);
  },
);

test.each([
  "schedule",
  "active",
  "pending",
  "unread",
  "no-start",
  "two-starts",
  "daily",
  "producer",
  "skipped",
  "two-recoveries",
  "unknown-daily",
  "self",
  "gap",
  "incomplete",
  "range",
  "old-range",
])("missing recovery evidence does not permit a start with %s", (fault) => {
  const f = missingRecovery();
  const prior = f.before.checkpoint;
  const row = prior.entries.at(-1)!;
  const jobs = row.jobs!;
  const fresh = f.listing();
  if (fault === "schedule") row.run.event = "schedule";
  if (fault === "active") row.run.status = "in_progress";
  if (fault === "pending") jobs[1]!.status = "in_progress";
  if (fault === "unread") delete row.jobs;
  if (fault === "no-start") jobs.shift();
  if (fault === "two-starts") jobs.push({ ...jobs[0]!, id: 49 });
  if (fault === "daily") jobs[0]!.conclusion = "failure";
  if (fault === "producer") jobs[2]!.conclusion = "success";
  if (fault === "skipped") jobs[1]!.conclusion = "skipped";
  if (fault === "two-recoveries") jobs.push({ ...jobs[1]!, id: 43 });
  if (fault === "unknown-daily") jobs.push({ ...jobs[1]!, id: 43, name: "Quality daily new" });
  if (fault === "self") prior.source.runId = row.run.id;
  if (fault === "gap") fresh.ranges[0]!.from = new Date(1000).toISOString();
  if (fault === "incomplete") fresh.ranges[0]!.complete = false;
  if (fault === "range") fresh.ranges.pop();
  if (fault === "old-range") prior.ranges.pop();
  expect(classifyAdmission(f.get, fresh, prior).complete).toBe(false);
});

/** What `mode=quality-diagnose` leaves: the start and both producers skipped, the diagnosis run. */
function missingDiagnose() {
  const f = missingRecovery();
  const row = f.before.checkpoint.entries.at(-1)!;
  row.jobs = row.jobs!.filter((j) => j.name !== "Quality diagnosis start");
  row.jobs.find((j) => j.name === "Quality daily recovery")!.name = "Quality diagnosis";
  return { ...f, jobs: row.jobs };
}

test.each(["success", "failure"] as const)(
  "a deleted run that only diagnosed, ending in %s, does not hold back the next start",
  (conclusion) => {
    const { get, listing, before, jobs } = missingDiagnose();
    jobs.find((j) => j.name === "Quality diagnosis")!.conclusion = conclusion;
    expect(classifyAdmission(get, listing(), before.checkpoint).complete).toBe(true);
  },
);

test.each(["producer ran", "diagnosis skipped", "start ran"])(
  "a deleted run that diagnosed holds back the next start when its %s",
  (fault) => {
    const { get, listing, before, jobs } = missingDiagnose();
    const name = {
      "producer ran": "Quality daily MCP",
      "diagnosis skipped": "Quality diagnosis",
      "start ran": "Quality daily start",
    }[fault];
    jobs.find((j) => j.name === name)!.conclusion =
      fault === "diagnosis skipped" ? "skipped" : "failure";
    expect(classifyAdmission(get, listing(), before.checkpoint).complete).toBe(false);
  },
);

test("an authenticated malformed proof cannot fall back to an earlier valid run", async () => {
  const f = missingRecovery();
  const saved = classifyAdmission(f.get, f.listing(), f.before.checkpoint).checkpoint;
  saved.missingEvidence![0]!.entry.jobs![0]!.run_attempt = 2;
  await expect(replay(f, [saved, f.before.checkpoint])).rejects.toThrow("admission-binding");
});

test("a temporary read failure on reappearance can be retried with the same jobs in another order", () => {
  const f = missingRecovery();
  f.before.checkpoint.entries.at(-1)!.jobs![1]!.conclusion = "success";
  const saved = classifyAdmission(f.get, f.listing(), f.before.checkpoint).checkpoint;
  f.runs.push(f.recovery);
  const failed = classifyAdmission(
    () => {
      throw new Error("read-failed");
    },
    f.listing(),
    saved,
  );
  expect(failed.complete).toBe(false);
  f.jobs.get(4)![1]!.conclusion = "success";
  f.jobs.get(4)!.reverse();
  expect(classifyAdmission(f.get, f.listing(), failed.checkpoint).complete).toBe(true);
});

test("reappearing recovery jobs are read fresh and a contradiction survives another disappearance", () => {
  const f = missingRecovery();
  const saved = classifyAdmission(f.get, f.listing(), f.before.checkpoint).checkpoint;
  f.runs.push(f.recovery);
  const same = classifyAdmission(f.get, f.listing(), saved);
  expect(same.complete).toBe(true);
  f.jobs.get(4)![0]!.conclusion = "success";
  const changed = classifyAdmission(f.get, f.listing(), same.checkpoint);
  expect(changed.complete).toBe(false);
  f.runs.pop();
  expect(classifyAdmission(f.get, f.listing(), changed.checkpoint).complete).toBe(false);
});
