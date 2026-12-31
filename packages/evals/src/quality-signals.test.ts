import assert from "node:assert/strict";
import { test } from "vitest";
import { collectRun, MEASUREMENTS, runSchema, type Get } from "./quality-signals";

const now = Date.now();
const run = {
  id: 7,
  run_attempt: 2,
  path: ".github/workflows/eval.yml",
  event: "schedule",
  head_branch: "main",
  head_sha: "a".repeat(40),
  status: "completed",
  conclusion: "success",
  created_at: new Date(now - 60_000).toISOString(),
  updated_at: new Date(now).toISOString(),
};
function job(id = 10) {
  return {
    id,
    run_id: 7,
    run_attempt: 2,
    name: "eval",
    status: "completed",
    conclusion: "success",
    steps: [
      "Structured-output contract smoke (does the provider accept our schemas?)",
      "Promptfoo live eval (floor threshold)",
      "Golden retrieval with real embeddings (record-only)",
    ].map((name, index) => ({
      number: index + 1,
      name,
      status: "completed",
      conclusion: "success",
    })),
  };
}
function fixture(
  overrides: Partial<Omit<typeof run, "conclusion">> & { conclusion?: string | null } = {},
  jobs = [job()],
) {
  const paths: string[] = [];
  const current = { ...run, ...overrides };
  const get: Get = (path) => {
    paths.push(path);
    if (path === "repos/test/repo") return { default_branch: "main" };
    if (path.includes("/workflows/")) {
      assert.ok(path.includes("branch=main&event=schedule&created="));
      return { total_count: 1, workflow_runs: path.includes("/eval.yml/") ? [current] : [] };
    }
    if (path.endsWith("/runs/7") || path.endsWith(`/attempts/${current.run_attempt}`))
      return current;
    assert.ok(path.includes(`/runs/7/attempts/${current.run_attempt}/jobs?`));
    const page = Number(new URL(`https://example.test/${path}`).searchParams.get("page"));
    return { total_count: jobs.length, jobs: jobs.slice((page - 1) * 100, page * 100) };
  };
  return { get, paths, current };
}
function first(get: Get): Partial<ReturnType<typeof collectRun>> {
  try {
    return collectRun(
      get,
      "repos/test/repo",
      "main",
      "eval.yml",
      runSchema.parse(get("repos/test/repo/actions/runs/7")),
      now,
      36,
      false,
    );
  } catch (error) {
    return {
      state: "unavailable",
      reason: error instanceof Error ? error.message : "api-or-shape-error",
    };
  }
}

test("AC3: consumes every page of the pinned attempt and rejects incomplete, duplicate or changing snapshots", () => {
  const many = Array.from({ length: 101 }, (_, i) => ({
    ...job(i + 10),
    steps: i === 0 ? job().steps : [],
  }));
  const paged = fixture({}, many);
  assert.equal(first(paged.get)?.jobs?.length, 101);
  assert.ok(paged.paths.some((path) => path.endsWith("page=2")));
  for (const bad of [
    { total_count: 2, jobs: [] },
    { total_count: 2, jobs: [job(), job()] },
    { total_count: 1, jobs: [{ ...job(), run_attempt: 1 }] },
    { total_count: 1, jobs: [{ ...job(), run_id: 8 }] },
    { total_count: 0, jobs: [job()] },
    { total_count: 1, jobs: [{ ...job(), status: "unknown" }] },
  ]) {
    const runFixture = fixture();
    assert.equal(
      first((path) => (path.includes("/jobs?") ? bad : runFixture.get(path)))?.state,
      "unavailable",
    );
  }
  const runFixture = fixture();
  let readCount = 0;
  assert.equal(
    first((path) =>
      path.endsWith("/attempts/2") && ++readCount > 0
        ? { ...run, run_attempt: 3 }
        : runFixture.get(path),
    )?.reason,
    "run-changed",
  );
  const changes = fixture({}, many);
  assert.equal(
    first((path) =>
      path.endsWith("page=2") ? { total_count: 102, jobs: [many[100]] } : changes.get(path),
    )?.reason,
    "jobs-changed",
  );
});

test("C1: a finished harness run without a job row is a nonproducer; an unfinished one is pending", () => {
  const harness = (overrides: { status: string; conclusion: string | null }) => {
    const { get, current } = fixture(
      { path: ".github/workflows/harness-tests.yml", ...overrides },
      [],
    );
    return collectRun(
      get,
      "repos/test/repo",
      "main",
      "harness-tests.yml",
      runSchema.parse(current),
      now,
      36,
      false,
      true,
    );
  };
  assert.deepEqual(
    (({ state, reason }) => ({ state, reason }))(
      harness({ status: "completed", conclusion: "cancelled" }),
    ),
    { state: "skipped", reason: "not-daily" },
  );
  assert.equal(harness({ status: "queued", conclusion: null }).state, "pending");
  assert.equal(first(fixture({}, []).get)?.state, "unmeasured");
});

test("AC4: result, freshness and measured coverage are separate", () => {
  for (const [conclusion, expected] of [
    ["success", "success"],
    ["failure", "failure"],
    ["cancelled", "cancelled"],
    ["skipped", "skipped"],
    ["neutral", "unmeasured"],
    ["timed_out", "failure"],
  ]) {
    assert.equal(first(fixture({ conclusion }).get)?.state, expected);
  }
  assert.equal(first(fixture({ status: "in_progress" }).get)?.state, "pending");
  const stale = first(fixture({ created_at: new Date(now - 37 * 3_600_000).toISOString() }).get);
  assert.equal(stale?.state, "success");
  assert.equal(stale?.stale, true);
  const skipped = job();
  skipped.steps[0] = {
    number: 1,
    name: job().steps[0]!.name,
    status: "completed",
    conclusion: "skipped",
  };
  assert.equal(first(fixture({}, [skipped]).get)?.state, "unmeasured");
  const optional = job();
  optional.steps.push({
    number: 2,
    name: "Upload failure artifact",
    status: "completed",
    conclusion: "skipped",
  });
  assert.equal(first(fixture({}, [optional]).get)?.state, "success");
  assert.deepEqual(first(fixture({}, []).get)?.unmeasured, MEASUREMENTS["eval.yml"]);
});

test("AC2: every live eval measurement distinguishes missing, renamed, skipped and upload-only success", () => {
  const baseline = job();
  assert.deepEqual(first(fixture({}, [baseline]).get)?.unmeasured, []);
  for (const measurement of baseline.steps) {
    for (const replacement of [
      [],
      [{ ...measurement, name: "renamed measurement" }],
      [{ ...measurement, name: "Upload evaluation artifact" }],
      [{ ...measurement, conclusion: "skipped" }],
      [{ ...measurement, status: "in_progress", conclusion: "success" }],
      [measurement, measurement],
    ]) {
      const steps = baseline.steps.filter((s) => s.name !== measurement.name).concat(replacement);
      const signal = first(fixture({}, [{ ...baseline, steps }]).get);
      assert.equal(signal?.state, "unmeasured");
      assert.deepEqual(signal?.unmeasured, [measurement.name]);
    }
  }
  const uploadOnly = {
    ...baseline,
    steps: [
      { number: 1, name: "Upload evaluation artifact", status: "completed", conclusion: "success" },
    ],
  };
  assert.deepEqual(first(fixture({}, [uploadOnly]).get)?.unmeasured, MEASUREMENTS["eval.yml"]);
  const failure = {
    ...baseline,
    conclusion: "failure",
    steps: baseline.steps.map((s) => ({ ...s, conclusion: "failure" })),
  };
  const signal = first(fixture({ conclusion: "failure" }, [failure]).get);
  assert.equal(signal?.state, "failure");
  assert.deepEqual(signal?.unmeasured, []);
  assert.equal(
    first(fixture({ status: "in_progress", conclusion: null as unknown as string }, [baseline]).get)
      ?.state,
    "pending",
  );
});

test("D7: only scheduled first-attempt exploration sets freshness; missing and disabled stay visible", async () => {
  const { dailyFreshness } = await import("./quality-snapshot");
  const workflow = "harness-tests.yml",
    path = `.github/workflows/${workflow}`;
  const read = () => ({ path, state: "active" });
  const signal = (ageMs: number, attempt = 1, event = "schedule", name = "Quality daily MCP") => {
    const r = runSchema.parse({
      ...run,
      path,
      event,
      run_attempt: attempt,
      created_at: new Date(now - ageMs).toISOString(),
    });
    const jobs = [{ ...job(), name, run_attempt: attempt }];
    return collectRun(
      (p) => (p.includes("/jobs?") ? { total_count: 1, jobs } : r),
      "repos/test/repo",
      "main",
      workflow,
      r,
      now,
      36,
      true,
    );
  };
  assert.equal(dailyFreshness(read, "repos/test/repo", [signal(36 * 3600000)], false).stale, false);
  assert.equal(
    dailyFreshness(read, "repos/test/repo", [signal(36 * 3600000 + 1)], false).stale,
    true,
  );
  for (const s of [
    signal(1, 2),
    signal(1, 1, "workflow_dispatch"),
    signal(1, 1, "schedule", "Harness tests"),
  ])
    assert.equal(dailyFreshness(read, "repos/test/repo", [s], false).reason, "schedule-missing");
  assert.equal(
    dailyFreshness(read, "repos/test/repo", [signal(1)], true).reason,
    "schedule-unknown",
  );
  for (const state of ["disabled_inactivity", "disabled_manually", "disabled_fork", "deleted"])
    assert.equal(
      dailyFreshness(() => ({ path, state }), "repos/test/repo", [signal(1)], false).reason,
      state,
    );
  assert.equal(
    dailyFreshness(() => ({ path, state: "unknown" }), "repos/test/repo", [], false).state,
    "unavailable",
  );
  assert.equal(
    dailyFreshness(
      () => {
        throw new Error("network");
      },
      "repos/test/repo",
      [],
      false,
    ).state,
    "unavailable",
  );
});
