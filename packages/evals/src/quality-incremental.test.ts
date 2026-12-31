import {
  STRING_SHORT_MAX_LENGTH,
  STRING_MEDIUM_MAX_LENGTH,
  URL_MAX_LENGTH,
} from "@matchwire/schema";
import { describe, expect, test } from "vitest";
import { checkpointSchema, incremental, keyFor } from "./quality-incremental";
import { MEASUREMENTS, type Get } from "./quality-signals";
import type { Signal } from "./quality-snapshot";
const now = Date.now();
const repo = "test/repo";
const make = (id = 7, attempt = 1, conclusion = "success", created = now - 60_000) => ({
  id,
  run_attempt: attempt,
  path: ".github/workflows/eval.yml",
  event: "schedule",
  head_branch: "main",
  head_sha: "a".repeat(40),
  status: "completed",
  conclusion,
  created_at: new Date(created).toISOString(),
  updated_at: new Date(now).toISOString(),
});
function fixture(runs = [make()]) {
  const paths: string[] = [];
  const get: Get = (path) => {
    paths.push(path);
    if (path.includes("/workflows/harness-tests.yml/"))
      return { total_count: 0, workflow_runs: [] };
    const url = new URL(`https://example.test/${path}`);
    const page = Number(url.searchParams.get("page"));
    if (path.includes("/workflows/"))
      return {
        total_count: runs.length,
        workflow_runs: runs.slice((page - 1) * 100, page * 100),
      };
    const parts = url.pathname.split("/");
    const runIdIndex = parts.indexOf("runs") + 1;
    const id = Number(parts[runIdIndex]);
    const workflowRun = runs.find((r) => r.id === id);
    if (!workflowRun) throw new Error("deleted");
    const attempt = parts.includes("attempts")
      ? Number(parts[parts.indexOf("attempts") + 1])
      : workflowRun.run_attempt;
    if (path.includes("/jobs?"))
      return {
        total_count: 1,
        jobs: [
          {
            id: id * 10 + attempt,
            run_id: id,
            run_attempt: attempt,
            name: "eval",
            status: "completed",
            conclusion: workflowRun.conclusion,
            steps: MEASUREMENTS["eval.yml"]!.map((name, i) => ({
              number: i + 1,
              name,
              status: "completed",
              conclusion: workflowRun.conclusion,
            })),
          },
        ],
      };
    return { ...workflowRun, run_attempt: attempt };
  };
  return { get, paths };
}
const collectIncremental = (get: Get, extra: Partial<Parameters<typeof incremental>[1]> = {}) =>
  incremental(get, { repo, branch: "main", now, ...extra });
const key = keyFor(repo, "eval.yml", 7, 1);

function isDenseInterval(from: string | undefined, point: number, to: string | undefined) {
  return Date.parse(from!) <= point && Date.parse(to!) >= point;
}

describe("incremental collection", () => {
  test("restored equality: refreshed nested objects redeliver without new details", () => {
    const f = fixture([make(7, 1, "failure")]);
    const first = collectIncremental(f.get);
    const checkpoint = checkpointSchema.parse(JSON.parse(JSON.stringify(first.checkpoint)));
    const saved = JSON.stringify(checkpoint);
    f.paths.length = 0;
    const second = collectIncremental(
      (path) =>
        JSON.parse(
          JSON.stringify(f.get(path), (_key, value) =>
            value && typeof value === "object" && !Array.isArray(value)
              ? Object.fromEntries(Object.entries(value).reverse())
              : value,
          ),
        ),
      { checkpoint, reuseSnapshot: () => false },
    );
    expect(f.paths.filter((p) => p.includes("/jobs?"))).toHaveLength(1);
    expect(second.checkpoint.entries[key]!.signal).toEqual(checkpoint.entries[key]!.signal);
    expect(JSON.stringify(checkpoint)).toBe(saved);
    expect(second.summary.changed).toEqual([]);
    expect(second.summary.redelivered).toEqual([key]);
    expect(second.summary.eligible).toEqual([key]);
  });
  test.each<[string, (signal: Signal) => void]>([
    [
      "state",
      (s) => {
        s.state = "cancelled";
      },
    ],
    [
      "staleness",
      (s) => {
        s.stale = true;
      },
    ],
    [
      "reason",
      (s) => {
        s.reason = "previous observation";
      },
    ],
    [
      "run conclusion",
      (s) => {
        s.run!.conclusion = "timed_out";
      },
    ],
    [
      "job value",
      (s) => {
        s.jobs![0]!.name = "previous job";
      },
    ],
    [
      "step value",
      (s) => {
        s.jobs![0]!.steps[0]!.conclusion = "cancelled";
      },
    ],
    [
      "unmeasured membership",
      (s) => {
        s.unmeasured!.pop();
      },
    ],
    [
      "job order",
      (s) => {
        s.jobs!.reverse();
      },
    ],
    [
      "step order",
      (s) => {
        s.jobs![0]!.steps.reverse();
      },
    ],
    [
      "unmeasured order",
      (s) => {
        s.unmeasured!.reverse();
      },
    ],
  ])("refreshed %s differences remain new details", (_name, change) => {
    const f = fixture([make(7, 1, "failure")]);
    const job = collectIncremental(f.get).checkpoint.entries[key]!.signal!.jobs![0]!;
    // One measurement and one step that is not one: two steps to reorder, and
    // two measurements left unmeasured to reorder too.
    job.steps = [
      job.steps[0]!,
      { ...job.steps[0]!, number: 99, name: "Upload the Promptfoo results" },
    ];
    const jobs = [job, { ...job, id: job.id + 1, name: "other eval", steps: [] }];
    const get: Get = (p) => (p.includes("/jobs?") ? { total_count: jobs.length, jobs } : f.get(p));
    const checkpoint = collectIncremental(get).checkpoint;
    const signal = checkpoint.entries[key]!.signal!;
    expect(signal.jobs).toHaveLength(2);
    expect(signal.jobs![0]!.steps).toHaveLength(2);
    expect(signal.unmeasured).toHaveLength(2);
    change(signal);
    const saved = JSON.stringify(checkpoint);
    const result = collectIncremental(get, {
      checkpoint,
      reuseSnapshot: () => false,
    });
    expect(result.summary.changed).toEqual([key]);
    expect(result.summary.redelivered).toEqual([]);
    expect(JSON.stringify(checkpoint)).toBe(saved);
  });
  test("missing prior signal is a new observation", () => {
    const f = fixture([make(7, 1, "failure")]);
    const checkpoint = collectIncremental(f.get).checkpoint;
    delete checkpoint.entries[key]!.signal;
    const result = collectIncremental(f.get, { checkpoint });
    expect(result.summary.changed).toEqual([key]);
    expect(result.summary.redelivered).toEqual([]);
  });
  test("equal forced refresh preserves acknowledged receipt and evidence", () => {
    const f = fixture([make(7, 1, "failure")]);
    const evidence = [
      {
        id: 100,
        digest: `sha256:${"b".repeat(64)}`,
        expiresAt: new Date(now + 86400_000).toISOString(),
      },
    ];
    const first = collectIncremental(f.get, {
      evidence: () => evidence,
      receipts: [{ key, processed: "issue:123", durableEvidence: "original:123" }],
    });
    expect(first.checkpoint.entries[key]!.pending).toEqual([]);
    const checkpoint = checkpointSchema.parse(JSON.parse(JSON.stringify(first.checkpoint)));
    f.paths.length = 0;
    const second = collectIncremental(f.get, {
      checkpoint,
      reuseSnapshot: () => false,
      evidence: () => evidence,
    });
    expect(f.paths.filter((p) => p.includes("/jobs?"))).toHaveLength(1);
    expect(second.summary.changed).toEqual([]);
    expect(second.summary.eligible).toEqual([]);
    expect(second.summary.redelivered).toEqual([]);
    expect(second.checkpoint.entries[key]!.receipt).toEqual(checkpoint.entries[key]!.receipt);
    expect(second.checkpoint.entries[key]!.evidence).toEqual(evidence);
  });
  test.each(["missing durable evidence", "artifact", "snapshot"])(
    "refresh cannot acknowledge a writer with %s",
    (mode) => {
      const f = fixture([make(7, 1, "failure")]);
      const checkpoint = collectIncremental(f.get).checkpoint;
      const result = collectIncremental(
        (p) => {
          if (mode === "snapshot" && p.includes("/attempts/")) throw new Error("unavailable");
          return f.get(p);
        },
        {
          checkpoint,
          reuseSnapshot: () => false,
          evidence: mode === "artifact" ? () => [] : undefined,
          receipts: [
            {
              key,
              processed: "issue:123",
              durableEvidence: mode === "missing durable evidence" ? "" : "original:123",
            },
          ],
        },
      );
      expect(result.checkpoint.entries[key]!.receipt).toBeUndefined();
      expect(result.checkpoint.entries[key]!.pending).toContain("writer");
      if (mode !== "missing durable evidence")
        expect(result.checkpoint.entries[key]!.pending).toContain(mode);
      expect(result.summary.changed).toEqual([]);
      expect(result.summary.eligible).toEqual([key]);
      expect(result.summary.redelivered).toEqual([key]);
    },
  );
  test("C1/C2/C7: 101 runs across days, healthy cache has no writer pending or AI input", () => {
    const runsFixture = fixture(
      Array.from({ length: 101 }, (_, i) => make(i + 1, 1, "success", now - (i + 1) * 60_000)),
    );
    const first = collectIncremental(runsFixture.get);
    expect(first.summary.changed).toHaveLength(101);
    expect(first.summary.eligible).toEqual([]);
    expect(Object.values(first.checkpoint.entries).every((e) => !e.pending.length)).toBe(true);
    expect(runsFixture.paths.some((p) => p.endsWith("page=2"))).toBe(true);
    runsFixture.paths.length = 0;
    const second = collectIncremental(runsFixture.get, {
      checkpoint: first.checkpoint,
    });
    expect(second.summary.changed).toEqual([]);
    expect(second.summary.reconcileKeys).toBe(false);
    expect(runsFixture.paths.some((p) => p.includes("/attempts/"))).toBe(false);
  });
  test("C2/C4: old known run reruns 1 to 3, acquiring intermediate attempts without overwriting history", () => {
    const initial = collectIncremental(fixture([make(7, 1, "failure")]).get);
    const runsFixture = fixture([make(7, 3)]);
    const next = collectIncremental(runsFixture.get, {
      checkpoint: initial.checkpoint,
    });
    expect(next.checkpoint.entries[key]?.signal?.state).toBe("failure");
    expect(runsFixture.paths.filter((p) => p.includes("/jobs?"))).toHaveLength(2);
    expect(Object.keys(next.checkpoint.entries)).toHaveLength(3);
    expect(next.summary.redelivered).toEqual([key]);
  });
  test("C4/C5: changing and malformed attempt snapshots stay pending and recover", () => {
    const runsFixture = fixture();
    let readCount = 0;
    const bad = collectIncremental((p) =>
      p.endsWith("/attempts/1") && ++readCount === 2
        ? { ...make(), conclusion: "failure" }
        : runsFixture.get(p),
    );
    expect(bad.checkpoint.entries[key]?.pending).toEqual(["snapshot"]);
    expect(
      collectIncremental(runsFixture.get, { checkpoint: bad.checkpoint }).checkpoint.entries[key]
        ?.pending,
    ).toEqual([]);
    for (const patch of [
      { run_attempt: 3 },
      { id: 8 },
      { head_sha: "b".repeat(40) },
      { head_branch: "other" },
      { event: "pull_request" },
    ]) {
      expect(
        collectIncremental((p) =>
          p.endsWith("/attempts/1") ? { ...make(), ...patch } : runsFixture.get(p),
        ).checkpoint.entries[key]?.pending,
      ).toEqual(["snapshot"]);
    }
  });
  test("C5/A6: unknown writer is redelivered until both same-key processing and durable evidence are acknowledged", () => {
    const runsFixture = fixture([make(7, 1, "failure")]);
    const first = collectIncremental(runsFixture.get);
    expect(first.summary.eligible).toEqual([key]);
    const again = collectIncremental(runsFixture.get, {
      checkpoint: first.checkpoint,
    });
    expect(again.summary.changed).toEqual([]);
    expect(again.summary.redelivered).toEqual([key]);
    const missingEvidence = {
      key,
      processed: "issue:123",
      durableEvidence: "",
    };
    expect(
      collectIncremental(runsFixture.get, {
        checkpoint: again.checkpoint,
        receipts: [missingEvidence],
      }).summary.eligible,
    ).toEqual([key]);
    const done = collectIncremental(runsFixture.get, {
      checkpoint: again.checkpoint,
      receipts: [{ ...missingEvidence, durableEvidence: "regression:abc" }],
    });
    expect(done.summary.eligible).toEqual([]);
    expect(
      collectIncremental(runsFixture.get, { checkpoint: done.checkpoint }).summary.eligible,
    ).toEqual([]);
  });
  test("C6: absent/corrupt/version/repo/branch/key checkpoint restarts the whole window", () => {
    const saved = collectIncremental(fixture().get).checkpoint;
    for (const checkpoint of [
      undefined,
      {},
      { ...saved, version: 2 },
      { ...saved, repo: "other/repo" },
      { ...saved, branch: "other" },
      { ...saved, entries: { wrong: saved.entries[key] } },
    ]) {
      const runsFixture = fixture();
      const result = collectIncremental(runsFixture.get, { checkpoint });
      expect(result.summary.reconcileKeys).toBe(true);
      expect(result.summary.changed).toEqual([key]);
      expect(runsFixture.paths.some((p) => p.includes("created="))).toBe(true);
    }
  });
  test("C3: page failures, count drift and request/deadline limits preserve partial data and incomplete ranges", () => {
    const runs = Array.from({ length: 101 }, (_, i) => make(i + 1));
    const runsFixture = fixture(runs);
    for (const failing of [
      (p: string) => {
        if (p.endsWith("page=2") && p.includes("/workflows/"))
          throw new Error("private limit text");
        return runsFixture.get(p);
      },
      (p: string) =>
        p.endsWith("page=2") && p.includes("/workflows/")
          ? { total_count: 102, workflow_runs: [runs[100]] }
          : runsFixture.get(p),
    ]) {
      const partial = collectIncremental(failing);
      expect(partial.summary.ranges[0]?.complete).toBe(false);
      expect(Object.keys(partial.checkpoint.entries)).toHaveLength(100);
      expect(JSON.stringify(partial)).not.toContain("private limit text");
      expect(
        collectIncremental(runsFixture.get, {
          checkpoint: partial.checkpoint,
        }).summary.ranges.every((r) => r.complete),
      ).toBe(true);
    }
    expect(
      collectIncremental(runsFixture.get, { maxRequests: 1 }).summary.missing.length,
    ).toBeGreaterThan(0);
    expect(
      collectIncremental(runsFixture.get, { deadline: Date.now() - 1 }).summary.ranges[0]?.complete,
    ).toBe(false);
  });
  test("C3: 1000 cap divides second-precision intervals and explicitly fails unsplittable seconds", () => {
    const population = Array.from({ length: 1000 }, (_, i) =>
      make(i + 1, 1, "success", now - (i < 500 ? 20 * 86400_000 : 60_000)),
    );
    const runsFixture = fixture(population);
    const result = collectIncremental(
      (p) => {
        if (!p.includes("/workflows/eval.yml/")) return runsFixture.get(p);
        const url = new URL(`https://example.test/${p}`);
        const [from, to] = url.searchParams.get("created")!.split("..");
        const matching = population.filter(
          (r) =>
            Date.parse(r.created_at) >= Date.parse(from!) &&
            Date.parse(r.created_at) <= Date.parse(to!) + 999,
        );
        const page = Number(url.searchParams.get("page"));
        return {
          total_count: matching.length,
          workflow_runs: matching.slice((page - 1) * 100, page * 100),
        };
      },
      { maxRequests: 10000 },
    );
    expect(result.summary.ranges).toHaveLength(4);
    expect(result.summary.ranges.every((r) => r.complete)).toBe(true);
    const dense = collectIncremental((p) => {
      const [from, to] = new URL(`https://example.test/${p}`).searchParams
        .get("created")!
        .split("..");
      const point = Math.floor((now - 60_000) / 1000) * 1000;
      return {
        total_count: isDenseInterval(from, point, to) ? 1000 : 0,
        workflow_runs: [],
      };
    });
    expect(dense.summary.ranges.some((r) => !r.complete)).toBe(true);
  });
  test("C7: freshness uses creation, not rerun update; explicit dispatch cannot admit PR", () => {
    expect(
      collectIncremental(
        fixture([make(7, 3, "success", now - 37 * 3600_000)]).get,
      ).summary.signals.every((s) => s.stale),
    ).toBe(true);
    const runsFixture = fixture();
    expect(() =>
      collectIncremental((p) => ({ ...(runsFixture.get(p) as object), event: "pull_request" }), {
        runId: 7,
      }),
    ).toThrow();
  });
});

test("checkpoint boundary rejects oversized fields without truncating receipt references", () => {
  const checkpoint = collectIncremental(fixture([make(7, 1, "failure")]).get).checkpoint;
  const entry = checkpoint.entries[key]!;
  entry.receipt = {
    key,
    processed: "p".repeat(URL_MAX_LENGTH),
    durableEvidence: "d".repeat(URL_MAX_LENGTH),
  };
  expect(checkpointSchema.parse(checkpoint).entries[key]?.receipt).toEqual(entry.receipt);
  const cases: [string[], number][] = [
    [["repo"], STRING_SHORT_MAX_LENGTH],
    [["branch"], STRING_MEDIUM_MAX_LENGTH],
    [["entries", key, "workflow"], STRING_SHORT_MAX_LENGTH],
    [["entries", key, "updatedAt"], STRING_SHORT_MAX_LENGTH],
    [["entries", key, "pending", "0"], STRING_SHORT_MAX_LENGTH],
    [["entries", key, "signal", "reason"], STRING_MEDIUM_MAX_LENGTH],
    [["entries", key, "signal", "key"], STRING_MEDIUM_MAX_LENGTH],
    [["entries", key, "signal", "run", "head_branch"], STRING_MEDIUM_MAX_LENGTH],
    [["entries", key, "signal", "run", "path"], STRING_MEDIUM_MAX_LENGTH],
    [["entries", key, "signal", "run", "event"], STRING_SHORT_MAX_LENGTH],
    [["entries", key, "signal", "jobs", "0", "name"], STRING_MEDIUM_MAX_LENGTH],
    [["entries", key, "signal", "jobs", "0", "steps", "0", "name"], STRING_MEDIUM_MAX_LENGTH],
    [["entries", key, "receipt", "key"], STRING_MEDIUM_MAX_LENGTH],
    [["entries", key, "receipt", "processed"], URL_MAX_LENGTH],
    [["entries", key, "receipt", "durableEvidence"], URL_MAX_LENGTH],
  ];
  for (const [path, limit] of cases) {
    const document = structuredClone(checkpoint);
    let target: Record<string, unknown> = document;
    for (const segment of path.slice(0, -1)) target = target[segment] as Record<string, unknown>;
    target[path.at(-1)!] = "x".repeat(limit + 1);
    expect(checkpointSchema.safeParse(document).success, path.join(".")).toBe(false);
  }
  expect(
    checkpointSchema.safeParse({
      ...checkpoint,
      entries: { ["k".repeat(STRING_MEDIUM_MAX_LENGTH + 1)]: entry },
    }).success,
  ).toBe(false);
});
test("C3: split totals that change keep the enclosing interval incomplete", () => {
  let callCount = 0;
  const result = collectIncremental(() => ({
    total_count: ++callCount === 1 ? 1000 : 0,
    workflow_runs: [],
  }));
  expect(result.summary.missing).toContainEqual({
    workflow: "eval.yml",
    reason: "scan-incomplete",
  });
  expect(result.summary.ranges.some((r) => !r.complete)).toBe(true);
});
test("C5/C7: invalid latest metadata is never admitted under another run ID", () => {
  const runsFixture = fixture([make(7, 1, "failure")]);
  const result = collectIncremental((p) =>
    p.endsWith("/runs/7") ? make(8, 1, "failure") : runsFixture.get(p),
  );
  expect(result.summary.eligible).toEqual([]);
  expect(Object.keys(result.checkpoint.entries)).toEqual([key]);
  expect(result.checkpoint.entries[key]?.pending).toEqual(["metadata"]);
});
test("C3/C5: an extreme attempt count is bounded by the request budget", () => {
  const runsFixture = fixture([make(7, Number.MAX_SAFE_INTEGER)]);
  const result = collectIncremental(runsFixture.get, { maxRequests: 4 });
  expect(runsFixture.paths.length).toBeLessThanOrEqual(4);
  expect(result.summary.missing.some((m) => m.reason === "attempts-incomplete")).toBe(true);
});

test.each(["run", "job", "empty"])(
  "S3: unfinished %s is reread even at the same update time or an older attempt",
  (mode) => {
    for (const attempt of [1, 2]) {
      const f = fixture([make(7, 1, "failure")]);
      const checkpoint = collectIncremental(f.get).checkpoint;
      const signal = checkpoint.entries[key]!.signal!;
      if (mode === "run") signal.run!.status = "in_progress";
      if (mode === "job") signal.jobs![0]!.status = "in_progress";
      if (mode === "empty") signal.jobs = [];
      const current = fixture([make(7, attempt, "failure")]);
      const result = collectIncremental(current.get, { checkpoint });
      expect(current.paths.some((p) => p.includes("/attempts/1/jobs?"))).toBe(true);
      expect(result.checkpoint.entries[key]!.signal!.run!.status).toBe("completed");
      expect(result.checkpoint.entries[key]!.signal!.jobs![0]!.status).toBe("completed");
      expect(result.checkpoint.entries[key]!.pending).toEqual(["writer"]);
    }
  },
);

test.each(["failure", "changed", "budget"])(
  "S4: snapshot %s preserves evidence and receipt without acknowledging or retiring it",
  (mode) => {
    const f = fixture([make(7, 1, "failure")]);
    const checkpoint = collectIncremental(f.get).checkpoint;
    const entry = checkpoint.entries[key]!;
    entry.signal!.run!.status = "in_progress";
    entry.pending = [];
    entry.evidence = [
      {
        id: 100,
        digest: `sha256:${"b".repeat(64)}`,
        expiresAt: new Date(now + 86400000).toISOString(),
      },
    ];
    entry.receipt = {
      key,
      processed: "issue:1",
      durableEvidence: "original:1",
    };
    let attemptReads = 0,
      evidenceReads = 0,
      retired = 0;
    const result = collectIncremental(
      (p) => {
        if (p.endsWith("/attempts/1")) {
          attemptReads++;
          if (mode === "failure") throw new Error("unavailable");
          if (mode === "changed" && attemptReads === 2)
            return {
              ...make(7, 1, "failure"),
              updated_at: new Date(now + 1000).toISOString(),
            };
        }
        return f.get(p);
      },
      {
        checkpoint,
        runId: 7,
        maxRequests: mode === "budget" ? 2 : 2000,
        evidence: () => {
          evidenceReads++;
          return entry.evidence!;
        },
        retire: () => {
          retired++;
          return true;
        },
      },
    );
    expect(result.checkpoint.entries[key]!.pending).toContain("snapshot");
    expect(result.checkpoint.entries[key]!.evidence).toEqual(entry.evidence);
    expect(result.checkpoint.entries[key]!.receipt).toEqual(entry.receipt);
    expect(evidenceReads).toBe(0);
    expect(retired).toBe(0);
  },
);

// The attempt row is another view of the run: here it trails the run row by a second.
// `moved` shifts the run row itself, as `actions/runs/<id>` returns it, and `listed`
// shifts the same row as the scan window's listing returns it.
const attemptView = (get: Get, moved: () => number, listed = moved): Get => {
  const later = (row: ReturnType<typeof make>, created: number, updated: number) => ({
    ...row,
    created_at: new Date(Date.parse(row.created_at) + created).toISOString(),
    updated_at: new Date(Date.parse(row.updated_at) + updated).toISOString(),
  });
  return (path) => {
    const value = get(path) as ReturnType<typeof make>;
    if (/\/actions\/runs\/\d+\/attempts\/\d+$/.test(path))
      return later(value, 1000, moved() + 1000);
    if (/\/actions\/runs\/\d+$/.test(path)) return later(value, 0, moved());
    if (!path.includes("/workflows/")) return value;
    const page = value as unknown as {
      total_count: number;
      workflow_runs: (typeof value)[];
    };
    return {
      ...page,
      workflow_runs: page.workflow_runs.map((row) => later(row, 0, listed())),
    };
  };
};
// What a call asked of single runs, the scan window's listing aside.
const runReads = (paths: string[]) =>
  paths
    .filter((path) => path.includes("/actions/runs/"))
    .map((path) => path.split("/actions/runs/")[1]);
const rereads = (paths: string[]) =>
  paths.filter((path) => path.includes("/attempts/")).map((path) => path.split("/attempts/")[1]);
// One reread: the attempt row, its jobs page and the confirming attempt row.
const reread = ["1", "1/jobs?per_page=100&page=1", "1"];
// The scan window's listing returns nothing: every saved run is absent from it.
const unlisted =
  (get: Get): Get =>
  (path) =>
    path.includes("/workflows/") ? { total_count: 0, workflow_runs: [] } : get(path);
const outside = { now: now + 2 * 86400_000 };
// A checkpoint as the next call restores it, so an entry's bytes compare across calls.
const restored = (checkpoint: ReturnType<typeof incremental>["checkpoint"]) =>
  checkpointSchema.parse(JSON.parse(JSON.stringify(checkpoint)));
const beforeWindow = (conclusion: string) => make(7, 1, conclusion, now - 29 * 86400_000);

test.each(["success", "failure"])(
  "C6: a settled eval.yml entry (%s) is saved under its run row and reread only when that row moves",
  (conclusion) => {
    const f = fixture([make(7, 1, conclusion)]);
    let moved = 0;
    const get = attemptView(f.get, () => moved);
    const first = collectIncremental(get).checkpoint;
    expect(first.entries[key]!.pending).toEqual(conclusion === "success" ? [] : ["writer"]);
    expect(first.entries[key]!.updatedAt).toBe(make().updated_at);
    expect(first.entries[key]!.signal!.run!.updated_at).toBe(new Date(now + 1000).toISOString());
    f.paths.length = 0;
    const second = collectIncremental(get, {
      checkpoint: structuredClone(first),
    }).checkpoint;
    expect(runReads(f.paths)).toEqual([]);
    expect(second.entries[key]).toEqual(first.entries[key]);
    moved = 5000;
    f.paths.length = 0;
    const third = collectIncremental(get, {
      checkpoint: structuredClone(second),
    }).checkpoint;
    expect(runReads(f.paths)).toEqual(["7", ...reread.map((path) => `7/attempts/${path}`)]);
    expect(third.entries[key]!.updatedAt).toBe(new Date(now + 5000).toISOString());
    // A collection of one run by ID, as an acknowledgement proof makes, saves the same view.
    expect(collectIncremental(get, { runId: 7 }).checkpoint.entries[key]!.updatedAt).toBe(
      new Date(now + 5000).toISOString(),
    );
  },
);

test("C6: a failed eval.yml entry pending its evidence is carried unread; its evidence stage still runs", () => {
  const f = fixture([make(7, 1, "failure")]);
  const get = attemptView(f.get, () => 0);
  let staged = 0;
  const options = {
    evidence: () => {
      staged++;
      return [];
    },
  };
  const first = collectIncremental(get, options).checkpoint;
  expect(first.entries[key]!.pending).toEqual(["writer", "artifact"]);
  f.paths.length = 0;
  staged = 0;
  const second = collectIncremental(get, {
    ...options,
    checkpoint: structuredClone(first),
  });
  expect(runReads(f.paths)).toEqual([]);
  expect(staged).toBe(1);
  expect(second.checkpoint.entries[key]).toEqual(first.entries[key]);
  expect(second.summary.redelivered).toEqual([key]);
});

test("C6: a listing row behind its run carries the entry that call and rereads it once it catches up", () => {
  const f = fixture([make(7, 1, "failure")]);
  let moved = 0,
    listed = 0;
  const get = attemptView(
    f.get,
    () => moved,
    () => listed,
  );
  const first = collectIncremental(get).checkpoint;
  moved = 5000;
  f.paths.length = 0;
  const behind = collectIncremental(get, {
    checkpoint: structuredClone(first),
  }).checkpoint;
  expect(runReads(f.paths)).toEqual([]);
  expect(behind.entries[key]).toEqual(first.entries[key]);
  listed = 5000;
  const caught = collectIncremental(get, { checkpoint: behind }).checkpoint;
  expect(rereads(f.paths)).toEqual(reread);
  expect(caught.entries[key]!.updatedAt).toBe(new Date(now + 5000).toISOString());
});

test.each<[string, (entry: ReturnType<typeof entryOf>) => void]>([
  ["a pending snapshot", (entry) => entry.pending.push("snapshot")],
  ["pending metadata", (entry) => entry.pending.push("metadata")],
  ["a pending run", (entry) => entry.pending.push("run")],
  [
    "another commit",
    (entry) => {
      entry.signal!.run!.head_sha = "b".repeat(40);
    },
  ],
  [
    "another event",
    (entry) => {
      entry.signal!.run!.event = "workflow_dispatch";
    },
  ],
])(
  "C6: an entry inside the window saved with %s is reread though its run row has not moved",
  (_name, change) => {
    const f = fixture([make(7, 1, "failure")]);
    const checkpoint = collectIncremental(f.get).checkpoint;
    change(entryOf(checkpoint));
    f.paths.length = 0;
    const entry = entryOf(collectIncremental(f.get, { checkpoint }).checkpoint);
    expect(runReads(f.paths)).toEqual(["7", ...reread.map((path) => `7/attempts/${path}`)]);
    expect(entry.pending).toEqual(["writer"]);
    expect(entry.signal!.run).toMatchObject({
      head_sha: "a".repeat(40),
      event: "schedule",
    });
  },
);
const entryOf = (checkpoint: ReturnType<typeof incremental>["checkpoint"]) =>
  checkpoint.entries[key]!;

test("C4/C6: a rerun asks for its new attempt only; the settled older attempt is frozen", () => {
  const options = { evidence: () => [] };
  const first = restored(
    collectIncremental(fixture([make(7, 1, "failure")]).get, options).checkpoint,
  );
  const saved = JSON.stringify(first.entries[key]);
  const f = fixture([
    {
      ...make(7, 2, "failure"),
      updated_at: new Date(now + 5000).toISOString(),
    },
  ]);
  const next = collectIncremental(f.get, {
    ...options,
    checkpoint: first,
  }).checkpoint;
  expect(runReads(f.paths)).toEqual([
    "7",
    "7/attempts/2",
    "7/attempts/2/jobs?per_page=100&page=1",
    "7/attempts/2",
  ]);
  expect(JSON.stringify(next.entries[key])).toBe(saved);
  expect(next.entries[keyFor(repo, "eval.yml", 7, 2)]!.pending).toEqual(["writer", "artifact"]);
});

test.each([[["writer"]], [["writer", "artifact"]]])(
  "C2/C6: a settled entry that left the window (pending %j) is kept unread, its run deleted or not",
  (pending) => {
    const options = pending.includes("artifact") ? { evidence: () => [] } : {};
    const first = restored(
      collectIncremental(fixture([beforeWindow("failure")]).get, options).checkpoint,
    );
    expect(first.entries[key]!.pending).toEqual(pending);
    const saved = JSON.stringify(first.entries[key]);
    for (const runs of [[beforeWindow("failure")], []]) {
      const f = fixture(runs);
      const next = collectIncremental(unlisted(f.get), {
        ...options,
        ...outside,
        checkpoint: structuredClone(first),
      });
      expect(runReads(f.paths)).toEqual([]);
      expect(next.summary.missing).toEqual([
        { workflow: "eval.yml", runId: 7, reason: "outside-window" },
      ]);
      expect(JSON.stringify(next.checkpoint.entries[key])).toBe(saved);
      expect(next.summary.eligible).toEqual([key]);
      expect(next.summary.redelivered).toEqual([key]);
    }
  },
);

test.each(["snapshot", "metadata", "run"])(
  "C2/C6: an entry that left the window pending its %s is read by ID until it is whole; deletion is missing, not success",
  (marker) => {
    const first = collectIncremental(fixture([beforeWindow("failure")]).get).checkpoint;
    first.entries[key]!.pending.push(marker);
    const f = fixture([beforeWindow("failure")]);
    const broken = collectIncremental(
      unlisted((path) => {
        if (path.includes("/jobs?")) throw new Error("outage");
        return f.get(path);
      }),
      { ...outside, checkpoint: structuredClone(first) },
    );
    expect(runReads(f.paths)).toEqual(["7", "7/attempts/1"]);
    expect(broken.checkpoint.entries[key]!.pending).toEqual(
      expect.arrayContaining(["writer", marker, "snapshot"]),
    );
    f.paths.length = 0;
    const whole = collectIncremental(unlisted(f.get), {
      ...outside,
      checkpoint: broken.checkpoint,
    });
    // The row read by ID is not read a second time before its attempt.
    expect(runReads(f.paths)).toEqual(["7", ...reread.map((path) => `7/attempts/${path}`)]);
    expect(whole.checkpoint.entries[key]!.pending).toEqual(["writer"]);
    expect(whole.summary.missing).toEqual([
      { workflow: "eval.yml", runId: 7, reason: "outside-window" },
    ]);
    const gone = collectIncremental(unlisted(fixture([]).get), {
      ...outside,
      checkpoint: structuredClone(first),
    });
    expect(gone.summary.missing).toEqual([
      { workflow: "eval.yml", runId: 7, reason: "run-unavailable" },
    ]);
    expect(gone.checkpoint.entries[key]).toEqual(first.entries[key]);
    expect(gone.summary.eligible).toEqual([key]);
  },
);

test("C2/C6: a run that left the window is read by ID while any one of its entries is unsettled", () => {
  const rerun = { ...beforeWindow("failure"), run_attempt: 2 };
  const first = collectIncremental(fixture([rerun]).get).checkpoint;
  const latest = keyFor(repo, "eval.yml", 7, 2);
  expect(first.entries[key]!.pending).toEqual(["writer"]);
  first.entries[latest]!.pending.push("metadata");
  const f = fixture([rerun]);
  const next = collectIncremental(unlisted(f.get), { ...outside, checkpoint: first });
  // The settled older attempt is frozen; the run is still read for the unknown one.
  expect(runReads(f.paths)).toEqual(["7", ...reread.map((path) => `7/attempts/2${path.slice(1)}`)]);
  expect(next.checkpoint.entries[latest]!.pending).toEqual(["writer"]);
});

test("C7: a collection of one run by ID reads its run row twice, as before, and carries a settled entry", () => {
  const f = fixture([make(7, 1, "failure")]);
  const first = restored(collectIncremental(f.get).checkpoint);
  f.paths.length = 0;
  const next = collectIncremental(f.get, { checkpoint: structuredClone(first), runId: 7 });
  expect(runReads(f.paths)).toEqual(["7", "7"]);
  expect(next.checkpoint.entries[key]).toEqual(first.entries[key]);
});

test("a pending harness-tests.yml run the listing omits is read by ID and again in its turn, as before", () => {
  const f = fixture([{ ...make(7, 1, "failure"), path: ".github/workflows/harness-tests.yml" }]);
  const get: Get = (path) => {
    const value = f.get(path);
    if (!path.includes("/jobs?")) return value;
    const page = value as { total_count: number; jobs: object[] };
    return { ...page, jobs: page.jobs.map((job) => ({ ...job, name: "Quality daily MCP" })) };
  };
  const first = collectIncremental(get, { runId: 7 }).checkpoint;
  expect(first.entries[keyFor(repo, "harness-tests.yml", 7, 1)]!.pending).toEqual(["writer"]);
  f.paths.length = 0;
  collectIncremental(get, { checkpoint: first });
  expect(runReads(f.paths)).toEqual(["7", "7"]);
});

test("C6: a settled entry inside the window that the listing omits is read by ID, and only its run row", () => {
  const first = restored(collectIncremental(fixture([make(7, 1, "failure")]).get).checkpoint);
  const saved = JSON.stringify(first.entries[key]);
  const f = fixture([make(7, 1, "failure")]);
  const next = collectIncremental(unlisted(f.get), { checkpoint: first });
  expect(runReads(f.paths)).toEqual(["7"]);
  expect(JSON.stringify(next.checkpoint.entries[key])).toBe(saved);
  expect(next.summary.missing).toEqual([]);
});

test.each(["inside", "outside"])(
  "C6: a success left waiting by a partial round (%s the window) is reread and owes nothing again",
  (place) => {
    const checkpoint = collectIncremental(fixture([beforeWindow("success")]).get).checkpoint;
    expect(checkpoint.entries[key]!.pending).toEqual([]);
    checkpoint.entries[key]!.pending = ["writer", "artifact"];
    const f = fixture([beforeWindow("success")]);
    const result = collectIncremental(place === "inside" ? f.get : unlisted(f.get), {
      ...(place === "inside" ? {} : outside),
      checkpoint,
      evidence: () => [],
    });
    expect(rereads(f.paths)).toEqual(reread);
    expect(result.summary.eligible).toEqual([]);
    // Owing nothing, the entry that left the window is forgotten as any success is.
    if (place === "inside") expect(result.checkpoint.entries[key]!.pending).toEqual([]);
    else expect(result.checkpoint.entries).toEqual({});
  },
);

test("C6: a success that owes a writer for the evidence it holds keeps owing it, unread", () => {
  const f = fixture();
  const evidence = () => [
    {
      id: 100,
      digest: `sha256:${"b".repeat(64)}`,
      expiresAt: new Date(now + 86400_000).toISOString(),
    },
  ];
  // Acknowledged first, the success then gains evidence no writer has confirmed.
  const receipts = [{ key, processed: "issue:1", durableEvidence: "original:1" }];
  const acknowledged = collectIncremental(f.get, { receipts }).checkpoint;
  const owing = collectIncremental(f.get, { checkpoint: acknowledged, evidence }).checkpoint;
  expect(owing.entries[key]).toMatchObject({ pending: ["writer"], evidence: evidence() });
  expect(owing.entries[key]!.receipt).toBeUndefined();
  f.paths.length = 0;
  const next = collectIncremental(f.get, { checkpoint: structuredClone(owing), evidence });
  expect(runReads(f.paths)).toEqual([]);
  expect(next.checkpoint.entries[key]).toEqual(owing.entries[key]);
  expect(next.summary.eligible).toEqual([key]);
});

test("C3/C6: once the listing is read a settled entry is carried whole, whatever budget is left", () => {
  const f = fixture([make(7, 1, "failure")]);
  const first = restored(collectIncremental(f.get).checkpoint);
  const saved = JSON.stringify(first.entries[key]);
  f.paths.length = 0;
  collectIncremental(f.get, { checkpoint: structuredClone(first) });
  const listings = f.paths.filter((path) => path.includes("/runs?")).length;
  expect(listings).toBeGreaterThan(0);
  const spent = collectIncremental(f.get, {
    checkpoint: first,
    maxRequests: listings,
  });
  expect(JSON.stringify(spent.checkpoint.entries[key])).toBe(saved);
  expect(spent.summary.missing).toEqual([]);
});
