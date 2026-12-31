import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectAndSave } from "./quality-collection";
import { expect, test } from "vitest";
import {
  dailyObservation,
  httpDailyPublications,
  dailyJobs,
  dailyRuns,
  dailyReservation,
  dailyReceipts,
  DAILY_JOB,
  DAILY_UI_JOB,
  DAILY_START_JOB,
  dailyMode,
  expectedDailyProducers,
  dailyProducerCensus,
  RECEIPT_STEP,
  downloadReceiptLog,
  transportError,
  httpDailyReceipts,
  ReceiptLogUnavailable,
  RECOVERY_JOB,
  COLLECTION_JOB,
  DIAGNOSIS_START_JOB,
  DIAGNOSIS_JOB,
  WRITER_JOB,
  PUBLICATION_JOBS,
  ReceiptMetadataUnavailable,
  type ReceiptProbe,
} from "./quality-daily";
import { incremental } from "./quality-incremental";
import { carryExplored } from "./quality-purposes";
const rerunOf = <T extends object>(start: T) => ({ ...start, start: false });
import { collectRun, runSchema, jobSchema, type Get } from "./quality-snapshot";
const now = Date.now(),
  midnight = Math.floor(now / 86400000) * 86400000;
const run = (id = 7, created = midnight, attempt = 1) =>
  runSchema.parse({
    id,
    run_attempt: attempt,
    path: ".github/workflows/harness-tests.yml",
    event: "workflow_dispatch",
    head_branch: "main",
    head_sha: "a".repeat(40),
    status: "completed",
    conclusion: "success",
    created_at: new Date(created).toISOString(),
    updated_at: new Date(now).toISOString(),
  });
/** The JST day a run was created on, as a reservation states it. */
const jst = (created: { created_at: string } | undefined) =>
  new Date(Date.parse(created?.created_at ?? "") + 9 * 3600000).toISOString().slice(0, 10);
const job = (id = 10, name = DAILY_JOB, runId = 7) => ({
  id,
  name,
  run_id: runId,
  run_attempt: 1,
  status: "completed",
  conclusion: "success",
  steps: [{ number: 1, name: RECEIPT_STEP, status: "completed", conclusion: "success" }],
});
const source = {
  repo: "matchwire/matchwire",
  branch: "main",
  workflow: "harness-tests.yml",
  runId: 7,
  attempt: 1,
  jobId: 10,
  sha: "a".repeat(40),
};
const receipt = { id: 20, kind: "quality-evidence", digest: `sha256:${"b".repeat(64)}`, source };
const get: Get = (p) =>
  p.includes("event=schedule")
    ? { total_count: 0, workflow_runs: [] }
    : p.includes("/workflows/")
      ? {
          total_count: p.includes("harness-tests") ? 1 : 0,
          workflow_runs: p.includes("harness-tests") ? [run()] : [],
        }
      : p.includes("/jobs?")
        ? { total_count: 1, jobs: [job()] }
        : run();
const log = (value: unknown = receipt) =>
  Buffer.from(`timestamp ${JSON.stringify({ dailyReceipt: 1, receipt: value })}\n`);

test("W3: all five fixed jobs retain independent authenticated receipts including the writer", () => {
  const jobs = [DAILY_JOB, COLLECTION_JOB, DIAGNOSIS_START_JOB, DIAGNOSIS_JOB, WRITER_JOB].map(
    (name, i) => job(10 + i, name),
  );
  const receipts = jobs.map((j) => ({
    ...receipt,
    id: j.id + 100,
    source: { ...source, jobId: j.id },
    kind: j.name === DAILY_JOB ? "quality-evidence" : "quality-checkpoint",
  }));
  const read: Get = (p) => (p.includes("/jobs?") ? { total_count: jobs.length, jobs } : get(p));
  expect(
    dailyReceipts(
      read,
      (p) => log(receipts.find((r) => p.includes(`/jobs/${r.source.jobId}/`))),
      7,
      1,
      "main",
    ),
  ).toEqual(receipts);
  jobs.push(job(99, WRITER_JOB));
  expect(() => dailyReceipts(read, () => log(), 7, 1, "main")).toThrow("receipt-jobs");
});

test("A2/A3: explicit recovery never reserves a day but its checkpoint remains discoverable", () => {
  const nextMidnight = midnight;
  const normal = run(7, midnight - 86400000),
    recovery = run(8, nextMidnight),
    next = run(9, nextMidnight);
  const recoveryJob = job(11, RECOVERY_JOB, 8);
  const read: Get = (p) =>
    p.includes("event=schedule")
      ? { total_count: 0, workflow_runs: [] }
      : p.includes("/workflows/")
        ? {
            total_count: p.includes("harness-tests") ? 3 : 0,
            workflow_runs: p.includes("harness-tests") ? [normal, recovery, next] : [],
          }
        : p.includes("/runs/8")
          ? p.includes("/jobs?")
            ? { total_count: 1, jobs: [recoveryJob] }
            : recovery
          : p.includes("/runs/9")
            ? p.includes("/jobs?")
              ? { total_count: 1, jobs: [job(12, DAILY_JOB, 9)] }
              : next
            : get(p);
  expect(dailyRuns(read, "main").map((r) => r.id)).toEqual([7, 9]);
  expect(dailyRuns(read, "main", true).map((r) => r.id)).toEqual([7, 8, 9]);
  expect(dailyReservation(next, dailyRuns(read, "main"))).toMatchObject({
    start: true,
    selection: "least-recently-explored",
  });
  expect(dailyReservation(run(10, nextMidnight), dailyRuns(read, "main")).start).toBe(false);
  const checkpoint = {
    ...receipt,
    kind: "quality-checkpoint",
    source: { ...source, runId: 8, jobId: 11 },
  };
  expect(dailyReceipts(read, () => log(checkpoint), 8, 1, "main")).toEqual([checkpoint]);
  expect(() =>
    dailyReceipts(read, () => log({ ...checkpoint, kind: "quality-evidence" }), 8, 1, "main"),
  ).toThrow();
  const first = incremental(read, { repo: "matchwire/matchwire", branch: "main", now: Date.now() });
  const resumed = incremental(read, {
    repo: "matchwire/matchwire",
    branch: "main",
    now: Date.now(),
    checkpoint: first.checkpoint,
  });
  expect(Object.values(resumed.checkpoint.entries).map((e) => e.runId)).not.toContain(8);
  expect(Object.values(resumed.checkpoint.entries).find((e) => e.runId === 7)?.pending).toContain(
    "writer",
  );
});

test("A3: HTTP receipt acquisition separates API, redirect and body failures without retaining private data", async () => {
  const secret = "private-token";
  for (const status of [401, 403, 404, 429, 500]) {
    const request: typeof fetch = async () => new Response("private body", { status });
    const result = (await downloadReceiptLog(10, secret, request)).http;
    expect(result).toEqual({ phase: "api", apiStatus: status, bytes: 12, complete: true });
  }
  for (const status of [200, 403, 500]) {
    let count = 0;
    const request: typeof fetch = async (_input, init) => {
      expect(init?.redirect).toBe("manual");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      if (++count === 1) {
        expect(init?.headers).toMatchObject({ Authorization: `Bearer ${secret}` });
        return new Response(null, {
          status: 302,
          headers: { location: "https://example.invalid/private-signed-url" },
        });
      }
      expect(init?.headers).toBeUndefined();
      return new Response("private body", { status });
    };
    const result = (await downloadReceiptLog(10, secret, request)).http;
    expect(result).toEqual({
      phase: "redirect",
      apiStatus: 302,
      redirectStatus: status,
      bytes: 12,
      complete: true,
    });
    expect(JSON.stringify(result)).not.toMatch(/private|https|Bearer/);
  }
  for (const name of ["TimeoutError", "TypeError"]) {
    const request: typeof fetch = async () => {
      throw Object.assign(new Error("private https://x/?sig=Bearer+private"), { name });
    };
    const result = (await downloadReceiptLog(10, secret, request)).http;
    expect(result).toEqual({
      phase: "api",
      failure: name === "TimeoutError" ? "timeout" : "network",
      error: [{ name }],
    });
    expect(JSON.stringify(result)).not.toMatch(/private|https|Bearer/);
  }
  // A response-less rejection names its exception chain and the request it was in.
  const reset = () =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNRESET 20.1.2.3:443"), { code: "ECONNRESET" }),
    });
  const chain = [
    { name: "TypeError", message: "fetch failed" },
    { name: "Error", code: "ECONNRESET" },
  ];
  const rejectApi: typeof fetch = async () => {
    throw reset();
  };
  expect((await downloadReceiptLog(10, secret, rejectApi)).http).toEqual({
    phase: "api",
    failure: "network",
    error: chain,
  });
  let calls = 0;
  const rejectRedirect: typeof fetch = async () => {
    if (++calls === 1)
      return new Response(null, {
        status: 302,
        headers: { location: "https://example.invalid/private" },
      });
    throw reset();
  };
  expect((await downloadReceiptLog(10, secret, rejectRedirect)).http).toEqual({
    phase: "redirect",
    apiStatus: 302,
    failure: "network",
    error: chain,
  });
  // A bounded transport's wrapper carries its own verdict and the projection it already took.
  for (const reason of ["timeout", "deadline", "request-budget"]) {
    const wrapped: typeof fetch = async () => {
      throw Object.assign(new Error("collection-incomplete"), { reason, error: chain });
    };
    expect((await downloadReceiptLog(10, secret, wrapped)).http).toEqual({
      phase: "api",
      failure: reason,
      error: chain,
    });
  }
  const smuggled: typeof fetch = async () => {
    throw Object.assign(new Error("collection-incomplete"), {
      reason: "network",
      error: [{ name: "Error", message: "https://private" }, "https://private", { code: "X" }],
    });
  };
  expect((await downloadReceiptLog(10, secret, smuggled)).http).toEqual({
    phase: "api",
    failure: "network",
    error: [{ name: "Error" }],
  });
  // A carried link may bring its own cause chain; the record still holds at most four.
  let nested: unknown = { name: "Deep" };
  for (const name of ["L3", "L2", "L1"]) nested = { name, cause: nested };
  const overlong: typeof fetch = async () => {
    throw Object.assign(new Error("collection-incomplete"), {
      reason: "network",
      error: [nested, nested, nested, nested, nested],
    });
  };
  expect((await downloadReceiptLog(10, secret, overlong)).http.error).toHaveLength(4);
  const nullish: typeof fetch = async () => {
    throw null;
  };
  expect((await downloadReceiptLog(10, secret, nullish)).http).toEqual({
    phase: "api",
    failure: "network",
  });
  let count = 0;
  const broken: typeof fetch = async () =>
    ++count === 1
      ? new Response(null, {
          status: 302,
          headers: { location: "https://example.invalid/private" },
        })
      : new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(new Error("private transfer: https://example.invalid/private"));
            },
          }),
        );
  expect((await downloadReceiptLog(10, secret, broken)).http).toEqual({
    phase: "redirect",
    apiStatus: 302,
    redirectStatus: 200,
    bytes: 0,
    complete: false,
    failure: "network",
    error: [{ name: "Error" }],
  });
  const oversized: typeof fetch = async () => new Response(new Uint8Array(8 * 1024 * 1024 + 1));
  expect((await downloadReceiptLog(10, secret, oversized)).http).toMatchObject({
    complete: false,
    failure: "oversized",
  });
  const invalid: typeof fetch = async () =>
    new Response(null, { status: 302, headers: { location: "file:///private" } });
  expect((await downloadReceiptLog(10, secret, invalid)).http).toEqual({
    phase: "api",
    apiStatus: 302,
    failure: "invalid-redirect",
  });
});

test("A3: the exception projection keeps identity and a charset-bounded message, never a URL, host or token", () => {
  expect(
    transportError(
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNRESET 20.1.2.3:443"), { code: "ECONNRESET" }),
      }),
    ),
  ).toEqual([
    { name: "TypeError", message: "fetch failed" },
    { name: "Error", code: "ECONNRESET" },
  ]);
  let deep: unknown = { name: "E5" };
  for (const name of ["E4", "E3", "E2", "E1"]) deep = { name, cause: deep };
  expect(transportError(deep).map((e) => e.name)).toEqual(["E1", "E2", "E3", "E4"]);
  for (const message of [
    "getaddrinfo ENOTFOUND api.github.com",
    "connect ECONNREFUSED 127.0.0.1:443",
    "connect ECONNREFUSED 2001:db8::1",
    "see https://example.invalid/x",
    "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "Authorization Bearer secret",
    "bearer secret",
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "x".repeat(121),
    "",
  ])
    expect(transportError(Object.assign(new Error(message), { code: "ECONNRESET" }))).toEqual([
      { name: "Error", code: "ECONNRESET" },
    ]);
  for (const message of [
    "other side closed",
    "socket hang up",
    "Headers Timeout Error",
    "terminated",
  ])
    expect(transportError(new Error(message))).toEqual([{ name: "Error", message }]);
  expect(
    transportError(Object.assign(new Error("fetch failed"), { code: "bad code/with=chars" })),
  ).toEqual([{ name: "Error", message: "fetch failed" }]);
  expect(transportError({ name: "not a token", code: "X", cause: { name: "Inner" } })).toEqual([
    { name: "Inner" },
  ]);
  expect(transportError({ name: "a".repeat(65), cause: { code: "ONLY_CODE" } })).toEqual([]);
  const hostile = {
    name: "Outer",
    get message(): string {
      throw new Error("accessor");
    },
  };
  expect(transportError({ name: "First", cause: hostile })).toEqual([{ name: "First" }]);
  expect(transportError("fetch failed")).toEqual([]);
  expect(transportError(undefined)).toEqual([]);
  expect(transportError(null)).toEqual([]);
  expect(transportError(42)).toEqual([]);
  // Expected undici/node shapes survive as codes.
  for (const code of [
    "ETIMEDOUT",
    "ENOTFOUND",
    "EAI_AGAIN",
    "UND_ERR_SOCKET",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "ABORT_ERR",
  ])
    expect(transportError(Object.assign(new Error("x.y"), { code }))).toEqual([
      { name: "Error", code },
    ]);
});

test("A1/A3: HTTP receipt acquisition is single-pass, bounded and still rejects wrong source", async () => {
  let callCount = 0;
  const requestFor =
    (body: Buffer): typeof fetch =>
    async () =>
      ++callCount % 2 === 1
        ? new Response(null, { status: 302, headers: { location: "https://example.invalid/log" } })
        : new Response(new Uint8Array(body));
  expect(
    await httpDailyReceipts(get, "token", 7, 1, "main", undefined, undefined, requestFor(log())),
  ).toEqual([receipt]);
  expect(callCount).toBe(2);
  callCount = 0;
  const wrongSource = log({ ...receipt, source: { ...source, sha: "c".repeat(40) } });
  await expect(
    httpDailyReceipts(get, "token", 7, 1, "main", undefined, undefined, requestFor(wrongSource)),
  ).rejects.toThrow("receipt-source");
  expect(callCount).toBe(2);
  callCount = 0;
  const failing: typeof fetch = async () => {
    callCount++;
    return new Response("private", { status: 403 });
  };
  await expect(
    httpDailyReceipts(get, "token", 7, 1, "main", undefined, undefined, failing),
  ).rejects.toBeInstanceOf(ReceiptLogUnavailable);
  expect(callCount).toBe(1);
  callCount = 0;
  expect(
    await httpDailyReceipts(
      get,
      "token",
      7,
      1,
      "main",
      { ...receipt, kind: "quality-evidence" },
      undefined,
      failing,
    ),
  ).toEqual([receipt]);
  expect(callCount).toBe(0);
  for (const jobs of [
    [job(), job(11)],
    [job(), job(11, "Quality daily collection"), job(12, RECOVERY_JOB)],
  ]) {
    const invalid: Get = (p) =>
      p.includes("/jobs?") ? { total_count: jobs.length, jobs } : get(p);
    await expect(
      httpDailyReceipts(invalid, "token", 7, 1, "main", undefined, undefined, failing),
    ).rejects.toThrow("receipt-jobs");
  }
  expect(callCount).toBe(0);
  await expect(
    httpDailyReceipts(
      get,
      "token",
      7,
      1,
      "main",
      undefined,
      undefined,
      requestFor(Buffer.alloc(8 * 1024 * 1024 + 1)),
    ),
  ).rejects.toMatchObject({ http: { complete: false, failure: "oversized" } });
});

test("A2/A4: one reservation per JST day, reruns never restart, recovery dispatches cannot rotate purpose", () => {
  expect(dailyReservation(run(), [run()]).start).toBe(true);
  expect(dailyReservation(run(8), [run(), run(8)]).start).toBe(false);
  expect(dailyReservation(run(7, midnight, 2), [run(7, midnight, 2)]).start).toBe(false);
  const jstMidnight = midnight + 15 * 3600000;
  const before = run(6, jstMidnight - 1),
    after = run(7, jstMidnight);
  const next = dailyReservation(after, [before, run(5, midnight), after]);
  expect(next).toMatchObject({
    start: true,
    selection: "least-recently-explored",
    purpose: "proposal",
    reason: "single eligible purpose",
    limits: { responses: 30, toolCalls: 100, milliseconds: 1800000 },
  });
  expect(dailyReservation(run(8, midnight + 2 * 86400000), [before, after]).selection).toBe(
    "recently-changed",
  );
});
test("A2/A3: metadata and jobs finish every page, unknown mode or incomplete pages refuse admission", () => {
  expect(dailyRuns(get, "main")).toHaveLength(1);
  const paged: Get = (p) =>
    p.includes("event=schedule")
      ? { total_count: 0, workflow_runs: [] }
      : p.includes("/workflows/")
        ? { total_count: 2, workflow_runs: p.endsWith("page=1") ? [run()] : [run(8)] }
        : p.includes("/runs/8/")
          ? { total_count: 1, jobs: [job(11, DAILY_JOB, 8)] }
          : get(p);
  expect(dailyRuns(paged, "main")).toHaveLength(2);
  for (const bad of [
    { total_count: 1, jobs: [] },
    { total_count: 2, jobs: [job(), job()] },
    { total_count: 0, jobs: [] },
  ])
    expect(() => dailyRuns((p) => (p.includes("/jobs?") ? bad : get(p)), "main")).toThrow();
  expect(() => dailyJobs(() => ({ total_count: 2, jobs: [] }), 7, 1)).toThrow();
  expect(() =>
    dailyRuns(() => {
      throw new Error("unknown");
    }, "main"),
  ).toThrow();
  expect(() => dailyRuns(get, "arbitrary")).toThrow();
});
test("A1/A3: receipt requires authenticated fixed job output, exact binding, one strict document and completed step", () => {
  expect(dailyReceipts(get, () => log(), 7, 1, "main")).toEqual([receipt]);
  const unavailable = () => {
    throw new Error("logs-not-published");
  };
  expect(
    dailyReceipts(get, unavailable, 7, 1, "main", { ...receipt, kind: "quality-evidence" }),
  ).toEqual([receipt]);
  expect(() =>
    dailyReceipts(get, unavailable, 7, 1, "main", {
      ...receipt,
      kind: "quality-evidence",
      source: { ...source, runId: 8 },
    }),
  ).toThrow("receipt-source");
  for (const invalid of [
    { ...receipt, source: { ...source, jobId: 11 } },
    { ...receipt, source: { ...source, sha: "c".repeat(40) } },
    { ...receipt, extra: true },
  ])
    expect(() => dailyReceipts(get, () => log(invalid), 7, 1, "main")).toThrow();
  expect(() => dailyReceipts(get, () => Buffer.concat([log(), log()]), 7, 1, "main")).toThrow();
  expect(() =>
    dailyReceipts(get, () => Buffer.from(JSON.stringify({ artifacts: [receipt] })), 7, 1, "main"),
  ).toThrow();
  expect(() =>
    dailyReceipts(
      (p) => (p.includes("/jobs?") ? { total_count: 1, jobs: [{ ...job(), steps: [] }] } : get(p)),
      () => log(),
      7,
      1,
      "main",
    ),
  ).toThrow("receipt-metadata-unavailable");
  expect(
    dailyReceipts(
      (p) =>
        p.includes("/jobs?")
          ? { total_count: 1, jobs: [job(10, "Quality actor exploration")] }
          : get(p),
      () => log(),
      7,
      1,
      "main",
    ),
  ).toEqual([]);
});
test("A3: unavailable receipt diagnostics retain the failed phase without error text or log content", () => {
  const probes: ReceiptProbe[] = [];
  const failure = Object.assign(new Error("private provider response"), {
    code: "ETIMEDOUT",
    status: null,
    signal: "SIGTERM",
    stderr: "secret",
    stdout: "private log",
  });
  expect(() =>
    dailyReceipts(
      get,
      () => {
        throw failure;
      },
      7,
      1,
      "main",
      undefined,
      (p) => probes.push(p),
    ),
  ).toThrow();
  expect(probes.at(-1)).toEqual({ phase: "download", jobId: 10 });
  expect(() =>
    dailyReceipts(
      get,
      () => Buffer.from("private provider response"),
      7,
      1,
      "main",
      undefined,
      (p) => probes.push(p),
    ),
  ).toThrow();
  expect(probes.at(-1)).toMatchObject({ phase: "receipt", receipts: 0, matches: false });
});
test("A1/A3: successful daily trials remain writer pending; proof and recovery-only runs are excluded", () => {
  const collect = (read: Get) =>
    incremental(read, { repo: "matchwire/matchwire", branch: "main", now: Date.now() });
  expect(Object.values(collect(get).checkpoint.entries)[0]?.pending).toEqual(["writer"]);
  for (const excludedJob of [
    job(10, "Quality actor exploration"),
    {
      ...job(),
      steps: [
        { number: 1, name: "Recover without starting", status: "completed", conclusion: "success" },
      ],
    },
  ])
    expect(
      collect((p) => (p.includes("/jobs?") ? { total_count: 1, jobs: [excludedJob] } : get(p)))
        .checkpoint.entries,
    ).toEqual({});
  // A finished run that never created a job row ran no daily job either: it is excluded
  // like the runs above, never left waiting on a writer.
  const jobless = collect((p) => (p.includes("/jobs?") ? { total_count: 0, jobs: [] } : get(p)));
  expect(jobless.checkpoint.entries).toEqual({});
});

test("writer discovery skips only never-started empty attempts, preserving strict admission", () => {
  for (const status of ["queued", "requested", "waiting", "pending", "in_progress", "completed"]) {
    for (const attempt of [1, 2]) {
      const read: Get = (p) =>
        p.includes("event=schedule")
          ? { total_count: 0, workflow_runs: [] }
          : p.includes("/workflows/")
            ? {
                total_count: 2,
                workflow_runs: [run(), { ...run(8, midnight, attempt), status, conclusion: null }],
              }
            : p.includes("/runs/8/")
              ? { total_count: 0, jobs: [] }
              : get(p);
      expect(() => dailyRuns(read, "main", true)).toThrow("unknown-daily-mode");
      if (attempt === 1 && !["in_progress", "completed"].includes(status))
        expect(dailyRuns(read, "main", true, true).map((r) => r.id)).toEqual([7]);
      else expect(() => dailyRuns(read, "main", true, true)).toThrow("unknown-daily-mode");
    }
  }
});

test("D2/D3: schedule and dispatch share admission and receipts while harness-only nights do not", () => {
  const scheduled = { ...run(8), event: "schedule" },
    harness = { ...run(9), event: "schedule" };
  const read: Get = (p) => {
    if (p.includes("/workflows/") && p.includes("/runs?")) {
      const values = p.includes("harness-tests")
        ? p.includes("event=schedule")
          ? [scheduled, harness]
          : [run()]
        : [];
      return { total_count: values.length, workflow_runs: values };
    }
    for (const r of [scheduled, harness])
      if (p.includes(`/runs/${r.id}`))
        return p.includes("/jobs?")
          ? { total_count: 1, jobs: [job(10, r.id === 8 ? DAILY_JOB : "Harness tests", r.id)] }
          : r;
    return get(p);
  };
  const runs = dailyRuns(read, "main");
  expect(runs.map((r) => r.id)).toEqual([7, 8]);
  expect(dailyReservation(scheduled, runs).start).toBe(false);
  expect(dailyReservation(run(), runs).start).toBe(false);
  expect(dailyReservation({ ...scheduled, run_attempt: 2 }, [scheduled]).start).toBe(false);
  const r = { ...receipt, source: { ...source, runId: 8 } };
  expect(dailyReceipts(read, () => log(r), 8, 1, "main")).toEqual([r]);
  expect(dailyReceipts(read, () => log(r), 9, 1, "main")).toEqual([]);
  const collected = incremental(read, { repo: "matchwire/matchwire", branch: "main", now });
  expect(Object.values(collected.checkpoint.entries).map((e) => e.runId)).toEqual([7, 8]);
  expect(() =>
    dailyRuns(
      (p) => (p.includes("event=schedule") ? { total_count: 1, workflow_runs: [run()] } : read(p)),
      "main",
    ),
  ).toThrow("runs-incomplete");
  expect(() =>
    dailyReceipts(
      (p) => (p.endsWith("/attempts/1") ? { ...scheduled, event: "pull_request" } : read(p)),
      () => log(r),
      8,
      1,
      "main",
    ),
  ).toThrow("receipt-run");
});

function copiedFixture(attempt = 2) {
  const names = [DAILY_JOB, COLLECTION_JOB, DIAGNOSIS_START_JOB, DIAGNOSIS_JOB, WRITER_JOB];
  const originals = names.map((name, i) => ({
    ...job(10 + i, name),
    started_at: new Date(midnight).toISOString(),
    completed_at: new Date(midnight + 1000).toISOString(),
  }));
  const copies = originals.map((j) => ({ ...j, id: j.id + 100, run_attempt: attempt }));
  const receipts = originals.map((j) => ({
    ...receipt,
    id: j.id + 20,
    kind: j.name === DAILY_JOB ? "quality-evidence" : "quality-checkpoint",
    source: { ...source, jobId: j.id },
  }));
  // Only writer actually executes in this attempt.
  receipts[4]!.source = { ...source, jobId: 114, attempt };
  const read: Get = (p) => {
    const original = p.includes("/attempts/1");
    if (p.includes("/jobs?")) return { total_count: 5, jobs: original ? originals : copies };
    return run(7, midnight, original ? 1 : attempt);
  };
  const download = (p: string) =>
    log(
      receipts.find(
        (r) =>
          p.includes(`/jobs/${r.source.jobId}/`) || p.includes(`/jobs/${r.source.jobId + 100}/`),
      ),
    );
  return { originals, copies, receipts, read, download };
}
test.each([2, 3])(
  "R1/R5: attempt %s authenticates original publications sequentially in both transports",
  async (attempt) => {
    const f = copiedFixture(attempt);
    expect(dailyReceipts(f.read, f.download, 7, attempt, "main")).toEqual(f.receipts);
    const ids: number[] = [];
    let path = "";
    const request: typeof fetch = async (input) => {
      if (String(input).startsWith("https://api.github.com/")) {
        path = String(input).slice("https://api.github.com/".length);
        ids.push(Number(path.split("/").at(-2)));
        return new Response(null, {
          status: 302,
          headers: { location: "https://example.invalid/log" },
        });
      }
      return new Response(new Uint8Array(f.download(path)));
    };
    expect(
      await httpDailyReceipts(f.read, "token", 7, attempt, "main", undefined, undefined, request),
    ).toEqual(f.receipts);
    expect(ids).toEqual([110, 10, 111, 11, 112, 12, 113, 13, 114]);
    // Later-page ownership is mandatory; duplicate, missing and changing pages fail closed.
    for (const fault of ["none", "duplicate", "missing", "changed"]) {
      const paged: Get = (p) =>
        p.includes("/attempts/1/jobs?")
          ? {
              total_count: fault === "changed" && p.endsWith("page=2") ? 6 : 5,
              jobs: p.endsWith("page=1")
                ? f.originals.slice(1)
                : fault === "missing"
                  ? []
                  : [f.originals[fault === "duplicate" ? 1 : 0]],
            }
          : f.read(p);
      if (fault === "none")
        expect(dailyReceipts(paged, f.download, 7, attempt, "main")).toEqual(f.receipts);
      else expect(() => dailyReceipts(paged, f.download, 7, attempt, "main")).toThrow();
    }
  },
);
test("R2/R5: copied logs cannot authorize foreign sources or unverifiable originals", () => {
  const changes = [
    { runId: 8 },
    { branch: "feature/other-branch" },
    { workflow: "evals.yml" },
    { sha: "c".repeat(40) },
    { attempt: 3 },
    { attempt: 2, jobId: 10 },
  ];
  for (const change of changes) {
    const f = copiedFixture();
    f.receipts[0]!.source = { ...source, ...change };
    expect(() => dailyReceipts(f.read, f.download, 7, 2, "main")).toThrow();
  }
  for (const patch of [
    { name: WRITER_JOB },
    { started_at: null },
    { completed_at: null },
    { started_at: new Date(midnight + 500).toISOString() },
    { status: "in_progress" },
    { conclusion: "failure" },
    { steps: [] },
  ]) {
    const f = copiedFixture();
    Object.assign(f.originals[0]!, patch);
    expect(() => dailyReceipts(f.read, f.download, 7, 2, "main")).toThrow();
  }
  for (const bad of [
    Buffer.alloc(0),
    Buffer.concat([log(), log()]),
    log({ ...receipt, id: 30, digest: `sha256:${"c".repeat(64)}` }),
    Buffer.alloc(8 * 1024 * 1024 + 1),
  ]) {
    const f = copiedFixture();
    expect(() =>
      dailyReceipts(f.read, (p) => (p.includes("/jobs/10/") ? bad : f.download(p)), 7, 2, "main"),
    ).toThrow();
  }
  const f = copiedFixture();
  expect(() =>
    dailyReceipts(f.read, f.download, 7, 2, "main", { ...receipt, kind: "quality-evidence" }),
  ).toThrow("receipt-source");
  expect(() =>
    dailyReceipts(
      (p) => (p.endsWith("/attempts/1") ? { ...run(), head_sha: "c".repeat(40) } : f.read(p)),
      f.download,
      7,
      2,
      "main",
    ),
  ).toThrow("receipt-source");
});

test("R4: collector drops only authenticated copy aliases and retains original pending", () => {
  for (const scenario of ["pending", "unknown", "new-artifact", "new-actor"]) {
    const directory = mkdtempSync(join(tmpdir(), "daily-copy-"));
    try {
      const f = copiedFixture();
      if (scenario === "new-actor") f.receipts[0]!.source = { ...source, attempt: 2, jobId: 110 };
      const read: Get = (p) => {
        if (p === "repos/matchwire/matchwire") return { id: 1, default_branch: "main" };
        if (p.includes("/workflows/")) {
          const rows =
            p.includes("harness-tests") && p.includes("event=workflow_dispatch")
              ? [run(7, midnight, 2)]
              : [];
          return { total_count: rows.length, workflow_runs: rows };
        }
        if (p.includes("/artifacts?"))
          return {
            total_count: scenario === "new-artifact" ? 1 : 0,
            artifacts:
              scenario === "new-artifact"
                ? [
                    {
                      id: 99,
                      name: "quality-evidence-7-2-110",
                      size_in_bytes: 1,
                      expired: false,
                      expires_at: new Date(now + 86400000).toISOString(),
                      digest: receipt.digest,
                      workflow_run: {
                        id: 7,
                        head_sha: source.sha,
                        head_branch: "main",
                        repository_id: 1,
                        head_repository_id: 1,
                      },
                    },
                  ]
                : [],
          };
        return f.read(p);
      };
      const first = incremental(read, { repo: "matchwire/matchwire", branch: "main", now });
      const original = Object.values(first.checkpoint.entries).find((e) => e.attempt === 1)!;
      expect(original).toBeDefined();

      const acknowledged = structuredClone(first.checkpoint);
      const priorAck = Object.values(acknowledged.entries).find((e) => e.attempt === 1)!;
      priorAck.receipt = {
        key: priorAck.signal!.key!,
        processed: "confirmed",
        durableEvidence: "retained",
      };
      const originalEvidence = [
        { id: 30, digest: receipt.digest, expiresAt: new Date(now + 86400000).toISOString() },
      ];
      priorAck.evidence = originalEvidence;
      const reconciled = incremental(read, {
        repo: "matchwire/matchwire",
        branch: "main",
        now,
        checkpoint: acknowledged,
        evidence: (e) => (e.attempt === 2 ? null : originalEvidence),
      });
      expect(Object.values(reconciled.checkpoint.entries)).toHaveLength(1);
      expect(Object.values(reconciled.checkpoint.entries)[0]?.receipt).toEqual(priorAck.receipt);
      const result = collectAndSave(
        read,
        (p) => {
          if (p.includes("/jobs/110/")) {
            if (scenario === "unknown") throw new Error("unavailable");
            return f.download(p);
          }
          return f.download(p);
        },
        {
          repo: "matchwire/matchwire",
          branch: "main",
          directory,
          output: join(directory, "summary"),
          checkpoint: first.checkpoint,
          now,
        },
      );
      const entries = Object.values(result.output.checkpoint.entries);
      const prior = entries.find((e) => e.attempt === 1)!;
      expect(prior).toBeDefined();
      expect(prior.pending).toContain("writer");
      const alias = entries.find((e) => e.attempt === 2);
      if (scenario === "pending") expect(alias).toBeUndefined();
      else expect(alias?.pending).toContain("artifact");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("receipt diagnostics retain complete source matching", () => {
  const probes: ReceiptProbe[] = [];
  expect(() =>
    dailyReceipts(
      get,
      () => log({ ...receipt, source: { ...source, sha: "c".repeat(40) } }),
      7,
      1,
      "main",
      undefined,
      (p) => probes.push(p),
    ),
  ).toThrow("receipt-source");
  expect(probes.at(-1)).toMatchObject({ phase: "receipt", matches: false });
});

const nativeJob = (
  listed: ReturnType<typeof job> & { started_at: string; completed_at: string },
) => ({
  ...listed,
  head_sha: source.sha,
  head_branch: "main",
  url: `https://api.github.com/repos/matchwire/matchwire/actions/jobs/${listed.id}`,
  run_url: `https://api.github.com/repos/matchwire/matchwire/actions/runs/${listed.run_id}`,
  html_url: `https://github.com/matchwire/matchwire/actions/runs/${listed.run_id}/job/${listed.id}`,
});
test.each([
  DAILY_JOB,
  COLLECTION_JOB,
  RECOVERY_JOB,
  DIAGNOSIS_START_JOB,
  DIAGNOSIS_JOB,
  WRITER_JOB,
])("A1/A2: empty listed steps recover one bound native publication: %s", async (name) => {
  const full = nativeJob({
    ...job(10, name),
    started_at: new Date(midnight).toISOString(),
    completed_at: new Date(now).toISOString(),
  });
  const expected = {
    ...receipt,
    kind: name === DAILY_JOB ? "quality-evidence" : "quality-checkpoint",
  };
  for (const http of [false, true]) {
    const calls: string[] = [];
    const read: Get = (p) => {
      calls.push(p);
      if (p.endsWith("/jobs/10")) return full;
      if (p.includes("/jobs?"))
        return {
          total_count: name === DIAGNOSIS_JOB ? 1 : 2,
          jobs: [
            { ...full, steps: [] },
            {
              ...job(11, DAILY_JOB),
              conclusion: "failure",
              steps: [{ number: 1, name: "setup", status: "completed", conclusion: "failure" }],
            },
          ].filter((j) => name !== DIAGNOSIS_JOB || j.id === full.id),
        };
      return get(p);
    };
    const request = async (url: string | URL | Request) =>
      String(url).startsWith("https://api.github.com/")
        ? new Response(null, { status: 302, headers: { location: "https://fixture.invalid/log" } })
        : new Response(log(expected).toString());
    const restored = http
      ? await httpDailyReceipts(read, "fixture", 7, 1, "main", undefined, undefined, request)
      : dailyReceipts(read, () => log(expected), 7, 1, "main");
    expect(restored).toEqual([expected]);
    expect(calls.filter((p) => p.endsWith("/jobs/10"))).toHaveLength(1);
  }
});
test("A2/A4: native metadata mismatches cannot be waived or fall back to logs", () => {
  const full = nativeJob({
    ...job(10, DIAGNOSIS_START_JOB),
    conclusion: "cancelled",
    started_at: new Date(midnight).toISOString(),
    completed_at: new Date(now).toISOString(),
  });
  for (const patch of [
    { steps: [] },
    { steps: null },
    { id: 11 },
    { run_id: 8 },
    { run_attempt: 2 },
    { name: DIAGNOSIS_JOB },
    { head_sha: "c".repeat(40) },
    { head_branch: "other" },
    { status: "in_progress" },
    { conclusion: "failure" },
    { conclusion: null },
    { started_at: null },
    { completed_at: null },
    { started_at: new Date(midnight - 1).toISOString() },
    { completed_at: new Date(now + 1).toISOString() },
    { url: "https://foreign.invalid" },
    { run_url: "https://foreign.invalid" },
    { html_url: "https://foreign.invalid" },
    { head_sha: undefined },
    { steps: [{ number: 0 }] },
    null,
  ]) {
    let direct = 0,
      logs = 0;
    const read: Get = (p) => {
      if (p.endsWith("/jobs/10")) {
        direct++;
        if (!patch) throw Error("network");
        return { ...full, ...patch };
      }
      return p.includes("/jobs?") ? { total_count: 1, jobs: [{ ...full, steps: [] }] } : get(p);
    };
    let thrown: unknown;
    try {
      dailyReceipts(
        read,
        () => {
          logs++;
          return log();
        },
        7,
        1,
        "main",
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ReceiptMetadataUnavailable);
    expect({ direct, logs }).toEqual({ direct: 1, logs: 0 });
    // The refusal names the listed job, its listed conclusion and why the reader stopped.
    const [field] = patch ? Object.keys(patch) : [],
      value = field ? (patch as Record<string, unknown>)[field] : undefined;
    expect((thrown as ReceiptMetadataUnavailable).job, JSON.stringify(patch)).toEqual({
      id: 10,
      conclusion: "cancelled",
      reason: !field
        ? "job-read"
        : field === "steps"
          ? Array.isArray(value) && !value.length
            ? "empty-steps"
            : "job-read"
          : ["id", "run_id", "run_attempt", "name", "status", "conclusion"].includes(field) ||
              (["started_at", "completed_at"].includes(field) && typeof value === "string")
            ? "job-binding"
            : "job-read",
    });
  }
  // Every publisher name proves a step-less failure or cancellation; a start still needs a
  // diagnosis that skipped or itself never ran, and a same-job receipt still contradicts.
  type Diagnosis = "skipped" | "executed" | "published" | "never-ran" | "unproven";
  const rows: {
    name: string;
    conclusion: string;
    diagnosis?: Diagnosis;
    allow: boolean;
    recovered?: boolean;
    inverted?: boolean;
  }[] = [
    ...PUBLICATION_JOBS.flatMap((name) => [
      { name, conclusion: "cancelled", allow: true },
      { name, conclusion: "cancelled", allow: false },
      { name, conclusion: "failure", allow: true },
      { name, conclusion: "failure", allow: false },
    ]),
    { name: DIAGNOSIS_START_JOB, conclusion: "cancelled", diagnosis: "executed", allow: true },
    { name: DIAGNOSIS_START_JOB, conclusion: "cancelled", diagnosis: "published", allow: true },
    { name: DIAGNOSIS_START_JOB, conclusion: "cancelled", diagnosis: "never-ran", allow: true },
    { name: DIAGNOSIS_START_JOB, conclusion: "cancelled", diagnosis: "unproven", allow: true },
    { name: DIAGNOSIS_START_JOB, conclusion: "success", allow: true },
    { name: DIAGNOSIS_START_JOB, conclusion: "timed_out", allow: true },
    { name: WRITER_JOB, conclusion: "timed_out", allow: true },
    { name: DIAGNOSIS_START_JOB, conclusion: "cancelled", allow: true, recovered: true },
    { name: WRITER_JOB, conclusion: "cancelled", allow: true, inverted: true },
    { name: WRITER_JOB, conclusion: "cancelled", allow: false, inverted: true },
    { name: DIAGNOSIS_START_JOB, conclusion: "cancelled", allow: true, inverted: true },
    { name: DAILY_JOB, conclusion: "failure", allow: true, inverted: true },
  ];
  for (const { name, conclusion, diagnosis = "skipped", allow, recovered, inverted } of rows) {
    const label = JSON.stringify({ name, conclusion, diagnosis, allow, recovered, inverted });
    const proved: number[] = [];
    const listed = {
      ...full,
      name,
      conclusion,
      steps: [],
      ...(inverted ? { started_at: new Date(now + 1000).toISOString() } : {}),
    };
    const sibling = {
      ...job(11, DIAGNOSIS_JOB),
      started_at: full.started_at,
      completed_at: full.completed_at,
      conclusion:
        diagnosis === "skipped"
          ? "skipped"
          : diagnosis === "executed"
            ? "failure"
            : diagnosis === "published"
              ? "success"
              : "cancelled",
      steps:
        diagnosis === "executed"
          ? [{ number: 1, name: "setup", status: "completed", conclusion: "failure" }]
          : diagnosis === "published"
            ? job(11, DIAGNOSIS_JOB).steps
            : [],
    };
    const read: Get = (p) =>
      p.endsWith("/jobs/10")
        ? { ...listed, steps: recovered ? full.steps : [] }
        : p.endsWith("/jobs/11")
          ? nativeJob({ ...sibling, started_at: full.started_at, completed_at: full.completed_at })
          : p.includes("/jobs?")
            ? {
                total_count: 3,
                jobs: [
                  { ...job(12, DAILY_JOB), status: "in_progress", conclusion: null, steps: [] },
                  listed,
                  sibling,
                ],
              }
            : get(p);
    const action = () =>
      dailyReceipts(
        read,
        () => log({ ...receipt, kind: "quality-checkpoint" }),
        7,
        1,
        "main",
        undefined,
        undefined,
        allow
          ? (_get, _run, candidate) => {
              proved.push(candidate.id);
              return !(diagnosis === "unproven" && candidate.id === 11);
            }
          : undefined,
      );
    const nonexecution = conclusion === "cancelled" || conclusion === "failure";
    const accepted =
      allow &&
      nonexecution &&
      !recovered &&
      (name !== DIAGNOSIS_START_JOB || ["skipped", "never-ran"].includes(diagnosis));
    if (recovered) expect(action(), label).toHaveLength(1);
    else if (accepted) expect(action(), label).toEqual([]);
    else {
      let thrown: unknown;
      try {
        action();
      } catch (error) {
        thrown = error;
      }
      expect(thrown, label).toBeInstanceOf(ReceiptMetadataUnavailable);
      expect((thrown as ReceiptMetadataUnavailable).job, label).toEqual({
        id: 10,
        conclusion,
        reason: inverted ? "job-binding" : "empty-steps",
      });
    }
    // One fresh proof per job: the start's guard proves the diagnosis once and reuses it.
    expect(proved, label).toEqual(
      recovered || !allow || !nonexecution
        ? []
        : name === DIAGNOSIS_START_JOB && ["never-ran", "unproven"].includes(diagnosis)
          ? diagnosis === "never-ran"
            ? [11, 10]
            : [11]
          : name === DIAGNOSIS_START_JOB && ["executed", "published"].includes(diagnosis)
            ? []
            : [10],
    );
  }
});
test("A1/A5: healthy, skipped, running and nonpublishers need no extra read; copies recover originals once", () => {
  for (const patch of [
    {},
    { conclusion: "skipped", steps: [] },
    { status: "in_progress", conclusion: null, steps: [] },
    { name: "other", steps: [] },
  ]) {
    const read: Get = (p) => {
      if (p.includes("/actions/jobs/")) throw Error("unexpected direct read");
      return p.includes("/jobs?") ? { total_count: 1, jobs: [{ ...job(), ...patch }] } : get(p);
    };
    expect(() => dailyReceipts(read, () => log(), 7, 1, "main")).not.toThrow();
  }
  const f = copiedFixture(),
    calls: number[] = [];
  const originals = structuredClone(f.originals);
  for (const j of f.originals) j.steps = [];
  const read: Get = (p) => {
    const direct = p.match(/\/actions\/jobs\/(\d+)$/);
    if (direct) {
      const id = Number(direct[1]);
      calls.push(id);
      return nativeJob(originals.find((j) => j.id === id)!);
    }
    return f.read(p);
  };
  expect(dailyReceipts(read, f.download, 7, 2, "main")).toEqual(f.receipts);
  expect(calls).toEqual(originals.map((j) => j.id));
});

test.each([false, true])(
  "N3: a failed actor never hides a sibling publication, http=%s",
  async (http) => {
    const actor = nativeJob({
      ...job(11, DAILY_JOB),
      conclusion: "failure",
      steps: [],
      started_at: new Date(now).toISOString(),
      completed_at: new Date(now).toISOString(),
    });
    const writer = { ...job(10, WRITER_JOB) };
    const expected = { ...receipt, kind: "quality-checkpoint" as const };
    const read: Get = (p) =>
      p.endsWith("/jobs/11")
        ? actor
        : p.includes("/jobs?")
          ? { total_count: 2, jobs: [actor, writer] }
          : get(p);
    const request = async (url: string | URL | Request) =>
      String(url).startsWith("https://api.github.com/")
        ? new Response(null, { status: 302, headers: { location: "https://fixture.invalid/log" } })
        : new Response(log(expected).toString());
    const proof = () => true;
    expect(
      http
        ? await httpDailyReceipts(
            read,
            "fixture",
            7,
            1,
            "main",
            undefined,
            undefined,
            request,
            proof,
          )
        : dailyReceipts(read, () => log(expected), 7, 1, "main", undefined, undefined, proof),
    ).toEqual([expected]);
    const conflicting = {
      ...receipt,
      kind: "quality-evidence" as const,
      source: { ...receipt.source, jobId: 11 },
    };
    const action = async () =>
      http
        ? httpDailyReceipts(read, "fixture", 7, 1, "main", conflicting, undefined, request, proof)
        : dailyReceipts(read, () => log(expected), 7, 1, "main", conflicting, undefined, proof);
    await expect(action()).rejects.toThrow("receipt-metadata-unavailable");
  },
);

test("observation shares only complete job pages; fresh reads still see later jobs", () => {
  let calls = 0,
    fail = true;
  const rows = Array.from({ length: 101 }, (_, i) => job(i + 1));
  const fresh: Get = (path) => {
    calls++;
    const page = Number(new URL(path, "https://example.test").searchParams.get("page"));
    if (page === 2 && fail) throw new Error("unavailable");
    return { total_count: rows.length, jobs: rows.slice((page - 1) * 100, page * 100) };
  };
  const observed = dailyObservation(fresh);
  expect(() => dailyJobs(observed.get, 7, 1)).toThrow();
  expect(calls).toBe(2);
  fail = false;
  expect(dailyJobs(observed.get, 7, 1)).toHaveLength(101);
  expect(calls).toBe(4);
  rows.push(job(102));
  expect(dailyJobs(observed.get, 7, 1)).toHaveLength(101);
  expect(calls).toBe(4);
  expect(dailyJobs(observed.fresh, 7, 1)).toHaveLength(102);
  expect(calls).toBe(6);
});

test("observation shares individually authenticated receipts even when a later job fails", async () => {
  const observed = dailyObservation(get);
  let calls = 0;
  const request: typeof fetch = async (url) => {
    calls++;
    return String(url).startsWith("https://api.github.com")
      ? new Response(null, { status: 302, headers: { location: "https://logs.example/receipt" } })
      : new Response(JSON.stringify({ dailyReceipt: 1, receipt }));
  };
  const context = { ...observed, complete: () => undefined };
  expect(
    await httpDailyReceipts(
      observed.get,
      "fixture",
      7,
      1,
      "main",
      undefined,
      undefined,
      request,
      undefined,
      context,
    ),
  ).toEqual([receipt]);
  expect(
    await httpDailyReceipts(
      observed.get,
      "fixture",
      7,
      1,
      "main",
      undefined,
      undefined,
      request,
      undefined,
      context,
    ),
  ).toEqual([receipt]);
  expect(calls).toBe(2);
  const partial = dailyObservation((path) =>
    path.includes("/jobs?") ? { total_count: 2, jobs: [job(), job(11, WRITER_JOB)] } : get(path),
  );
  await expect(
    httpDailyReceipts(
      partial.get,
      "fixture",
      7,
      1,
      "main",
      undefined,
      undefined,
      request,
      undefined,
      { ...partial, complete: () => undefined },
    ),
  ).rejects.toThrow();
  expect([...partial.receipts.entries()]).toEqual([[10, receipt]]);
});

test("paired daily reservations bind stable distinct trials and never renew a rerun", () => {
  const current = run();
  const first = dailyReservation(current, [current], true);
  const again = dailyReservation(current, [current], true);
  expect(first).toEqual(again);
  expect(first).toMatchObject({
    version: 3,
    start: true,
    purpose: "proposal",
    reason: "one catalog purpose per producer",
    trials: [
      { producer: "mcp", purpose: "proposal", reason: "sole-purpose" },
      { producer: "ui", purpose: "chat", reason: "day-rotation" },
    ],
  });
  if (!("trials" in first)) throw new Error("missing trials");
  expect(first.trials[0]?.trialId).not.toBe(first.trials[1]?.trialId);
  // The reservation as it is really written stamps both of its purposes.
  const stamp = { sha: current.head_sha, day: first.day, runId: current.id };
  expect(carryExplored({}, first, { sha: current.head_sha, runId: current.id })).toEqual({
    proposal: stamp,
    chat: stamp,
  });
  expect(carryExplored({ chat: stamp }, rerunOf(first), { sha: "b".repeat(40), runId: 9 })).toEqual(
    { chat: stamp },
  );
  const rerun = dailyReservation({ ...current, run_attempt: 2 }, [current], true);
  expect(rerun).toMatchObject({ start: false, trials: first.trials });
  expect(dailyReservation(current, [current, run(8)], true).start).toBe(false);
  expect(dailyReservation(current, [current, run(8, midnight - 86400000)], true)).toMatchObject({
    trials: [{ purpose: "proposal" }, { purpose: "interview" }],
  });
  expect(dailyReservation(current, [current])).not.toHaveProperty("version");
});

test("a paired reservation that starts chooses its UI purpose from the last reservations", () => {
  const day = 86400000;
  const current = run(1000, midnight + 10 * day);
  const prior = [run(100, midnight + 8 * day), run(101, midnight + 9 * day)];
  const last = (dayOf: string, runId: number) => ({
    sha: "b".repeat(40),
    day: dayOf,
    runId,
  });
  // A weekly row reserved the day before keeps these starts off the weekly turn.
  const explored = {
    proposal: last("2026-01-09", 101),
    chat: last("2026-01-09", 101),
    interview: last("2026-01-08", 100),
    "post-interview": last(jst(prior[1]), 101),
  };
  const reserve = (
    runs: ReturnType<typeof run>[],
    changed: ("chat" | "interview")[] | undefined,
    at = current,
    map: typeof explored | "unrestored" = explored,
  ) => {
    let asked = 0;
    const start = dailyReservation(at, [...runs, at], true, {
      explored: map === "unrestored" ? undefined : map,
      changed: () => {
        asked++;
        return changed && new Set(changed);
      },
    });
    if (!("trials" in start)) throw new Error("missing trials");
    return {
      selection: start.selection,
      start: start.start,
      mcp: start.trials[0],
      ui: {
        purpose: start.trials[1]?.purpose,
        reason: start.trials[1]?.reason,
      },
      asked,
    };
  };
  const mcp = { producer: "mcp", purpose: "proposal", reason: "sole-purpose" };
  // Two earlier days: a recently-changed day. The day rotation alone would name chat.
  expect(reserve(prior, ["chat"])).toMatchObject({
    selection: "recently-changed",
    start: true,
    mcp,
    ui: { purpose: "chat", reason: "changed-since-explored" },
    asked: 1,
  });
  expect(reserve(prior, ["chat", "interview"]).ui).toEqual({
    purpose: "interview",
    reason: "changed-since-explored",
  });
  expect(reserve(prior, []).ui).toEqual({
    purpose: "interview",
    reason: "no-change",
  });
  expect(reserve(prior, undefined).ui).toEqual({
    purpose: "interview",
    reason: "changes-unreadable",
  });
  // One earlier day: a least-recently-explored day, which never asks for a difference.
  expect(reserve(prior.slice(1), ["chat"])).toMatchObject({
    selection: "least-recently-explored",
    ui: { purpose: "interview", reason: "least-recently-explored" },
    asked: 0,
  });
  expect(
    reserve(prior, ["chat"], current, {
      ...explored,
      interview: undefined,
    } as never).ui,
  ).toEqual({ purpose: "interview", reason: "unexplored" });
  // No restored map, a rerun and a second run of the day keep the day rotation unread.
  expect(reserve(prior, ["interview"], current, "unrestored")).toMatchObject({
    ui: { purpose: "chat", reason: "day-rotation" },
    asked: 0,
  });
  expect(reserve(prior, ["chat"], { ...current, run_attempt: 2 })).toMatchObject({
    start: false,
    ui: { purpose: "chat", reason: "day-rotation" },
    asked: 0,
  });
  expect(reserve([...prior, run(102, midnight + 10 * day - 3600000)], ["chat"])).toMatchObject({
    start: false,
    asked: 0,
  });
  // The same rows, map and difference give the same reservation, trial ids included.
  const again = () =>
    dailyReservation(current, [...prior, current], true, {
      explored,
      changed: () => new Set(["chat" as const]),
    });
  expect(again()).toEqual(again());
});

test("K5: a start whose weekly rows rested seven JST days reserves one for the MCP trial alone", () => {
  const day = 86400000;
  const current = run(1000, midnight + 10 * day);
  const prior = [run(100, midnight + 8 * day), run(101, midnight + 9 * day)];
  const stamp = (at: number, runId: number) => ({
    sha: "b".repeat(40),
    day: jst(run(1, at)),
    runId,
  });
  const daily = {
    proposal: stamp(midnight + 9 * day, 101),
    chat: stamp(midnight + 9 * day, 101),
    interview: stamp(midnight + 8 * day, 100),
  };
  const reserve = (explored: Record<string, unknown> | undefined, at = current) => {
    const start = dailyReservation(at, [...prior, at], true, {
      explored: explored as never,
      changed: () => new Set(),
    });
    if (!("trials" in start)) throw new Error("missing trials");
    return start;
  };
  // A map written before the weekly rows existed: the first start is the first weekly turn.
  const first = reserve(daily);
  expect(first).toMatchObject({
    version: 3,
    start: true,
    purpose: "disclosure-authority",
    trials: [
      { producer: "mcp", purpose: "disclosure-authority", reason: "unexplored" },
      { producer: "ui", purpose: "interview", reason: "no-change" },
    ],
  });
  // The UI trial is the one the same start reserves off the weekly turn.
  const rested = { ...daily, "disclosure-authority": stamp(midnight + 4 * day, 90) };
  expect(reserve(rested).trials).toMatchObject([
    { purpose: "proposal", reason: "sole-purpose" },
    first.trials[1],
  ]);
  expect(
    reserve({ ...daily, "disclosure-authority": stamp(midnight + 3 * day, 90) }).trials[0],
  ).toMatchObject({ purpose: "post-interview", reason: "unexplored" });
  // The reservation stamps the weekly row, and the next day's start reads that stamp.
  const carried = carryExplored(daily, first, { sha: current.head_sha, runId: current.id });
  expect(carried).toMatchObject({
    "disclosure-authority": { sha: current.head_sha, day: first.day, runId: current.id },
  });
  expect(carried).not.toHaveProperty("proposal.runId", current.id);
  const next = run(1001, midnight + 11 * day);
  expect(
    dailyReservation(next, [...prior, current, next], true, {
      explored: carried,
      changed: () => new Set(),
    }),
  ).toMatchObject({ purpose: "proposal" });
});

test("a run created after the current one counts toward the selection but never the UI purpose", () => {
  const hour = 3600000;
  const current = run(1000, midnight + 50 * 86400000 + 7 * hour);
  const earlier = run(100, midnight + 49 * 86400000 + 7 * hour);
  const later = run(900, midnight + 51 * 86400000);
  const without = dailyReservation(current, [earlier, current], true);
  const withLater = dailyReservation(current, [earlier, later, current], true);
  if (!("trials" in without) || !("trials" in withLater)) throw new Error("missing trials");
  expect([without.selection, without.trials[1]?.purpose]).toEqual([
    "least-recently-explored",
    "interview",
  ]);
  expect([withLater.selection, withLater.trials[1]?.purpose]).toEqual([
    "recently-changed",
    "interview",
  ]);
});

test("the UI purpose counts the distinct earlier JST days, so a day with no run adds nothing", () => {
  const hour = 3600000;
  const current = run(1000, midnight + 50 * 86400000 + 7 * hour);
  // Days 47 and 49 ran and day 48 did not: two earlier days, not a three-day span.
  const runs = [
    run(100, midnight + 47 * 86400000 + 7 * hour),
    run(101, midnight + 49 * 86400000 + 7 * hour),
    current,
  ];
  const reservation = dailyReservation(current, runs, true);
  if (!("trials" in reservation)) throw new Error("missing trials");
  expect([reservation.selection, reservation.trials[1]?.purpose]).toEqual([
    "recently-changed",
    "chat",
  ]);
});

test("paired publication binds each producer receipt independently, including a supplied current receipt", () => {
  const jobs = [job(10), job(11, DAILY_UI_JOB), job(12, DAILY_START_JOB)];
  const receipts = jobs.map((j) => ({
    ...receipt,
    id: j.id + 100,
    source: { ...source, jobId: j.id },
    kind:
      j.name === DAILY_START_JOB ? ("quality-checkpoint" as const) : ("quality-evidence" as const),
  }));
  const read: Get = (p) => (p.includes("/jobs?") ? { total_count: jobs.length, jobs } : get(p));
  const downloads: string[] = [];
  const result = dailyReceipts(
    read,
    (path) => {
      downloads.push(path);
      return log(receipts.find((r) => path.includes(`/jobs/${r.source.jobId}/`)));
    },
    7,
    1,
    "main",
    receipts[0],
  );
  expect(result).toEqual(receipts);
  expect(downloads).toHaveLength(2);
  expect(downloads.some((p) => p.includes("/jobs/11/"))).toBe(true);
  expect(() => dailyReceipts(read, () => log(receipts[0]), 7, 1, "main")).toThrow();
});

test("start generation remains paired while producer jobs are queued or missing", () => {
  const start = { ...job(12, DAILY_START_JOB), status: "in_progress", conclusion: null, steps: [] };
  const jobs = [start, { ...job(10), status: "queued", conclusion: null, steps: [] }];
  expect(
    dailyMode(
      run(),
      jobs.map((j) => jobSchema.parse(j)),
    ),
  ).toBe("daily");
  expect(expectedDailyProducers(jobs.map((j) => jobSchema.parse(j)))).toEqual([
    DAILY_JOB,
    DAILY_UI_JOB,
  ]);
  expect(expectedDailyProducers([jobSchema.parse(job())])).toEqual([DAILY_JOB]);
});

test("an attempt that never created a job is not daily once its run finished, unknown before", () => {
  for (const status of ["queued", "requested", "waiting", "pending", "in_progress"] as const)
    expect(() => dailyMode({ ...run(), status, conclusion: null }, [])).toThrow(
      "unknown-daily-mode",
    );
  expect(dailyMode(run(), [])).toBe("other");
  expect(dailyMode({ ...run(), conclusion: "cancelled" }, [])).toBe("other");
  expect(dailyMode({ ...run(8, midnight, 2), status: "in_progress", conclusion: null }, [])).toBe(
    "other",
  );
});

test("daily census rejects an additional unknown producer without treating publisher jobs as producers", () => {
  const jobs = [job(10), job(11, DAILY_UI_JOB), job(12, DAILY_START_JOB)].map((j) =>
    jobSchema.parse(j),
  );
  const snapshot = () =>
    collectRun(
      (p) => (p.includes("/jobs?") ? { total_count: jobs.length, jobs } : run()),
      "repos/matchwire/matchwire",
      "main",
      "harness-tests.yml",
      run(),
      now,
      36,
      true,
    );
  expect(dailyProducerCensus(jobs).complete).toBe(true);
  expect(snapshot().state).toBe("success");
  for (const name of [COLLECTION_JOB, RECOVERY_JOB, DIAGNOSIS_JOB, WRITER_JOB, "Harness tests"]) {
    jobs.push(jobSchema.parse(job(14, name)));
    expect(dailyProducerCensus(jobs).jobs.map((j) => j.id)).toEqual([10, 11]);
    expect(snapshot().state).toBe("success");
    jobs.pop();
  }
  jobs.push(jobSchema.parse(job(14, "Quality daily unknown")));
  expect(dailyProducerCensus(jobs)).toMatchObject({ complete: false });
  expect(dailyProducerCensus(jobs).jobs.map((j) => j.id)).toEqual([10, 11, 14]);
  expect(snapshot().state).toBe("unmeasured");
});

test("paired purpose rotation counts prior JST days once while duplicate starts remain refused", () => {
  const current = run();
  const priorDay = run(8, midnight - 86400000);
  const duplicate = run(9, midnight - 86400000 + 1000);
  const reservation = (history: ReturnType<typeof run>[]) =>
    dailyReservation(current, [current, ...history], true);
  expect(reservation([priorDay])).toMatchObject({
    start: true,
    trials: [{ purpose: "proposal" }, { purpose: "interview" }],
  });
  expect(reservation([priorDay, duplicate])).toEqual(reservation([priorDay]));
  expect(reservation([duplicate, priorDay])).toEqual(reservation([priorDay]));
  expect(reservation([priorDay, duplicate, run(10, midnight - 2 * 86400000)])).toMatchObject({
    start: true,
    trials: [{ purpose: "proposal" }, { purpose: "chat" }],
  });
  expect(reservation([priorDay, duplicate, run(11, midnight + 1000)])).toMatchObject({
    start: false,
    trials: [{ purpose: "proposal" }, { purpose: "interview" }],
  });
  expect(
    dailyReservation({ ...current, run_attempt: 2 }, [current, priorDay, duplicate], true),
  ).toMatchObject({ start: false, trials: [{ purpose: "proposal" }, { purpose: "interview" }] });
});

test("paired daily snapshot never reports success from a successful start with incomplete producers", () => {
  const start = job(12, DAILY_START_JOB);
  const mcp = job(10);
  const ui = job(11, DAILY_UI_JOB);
  const snapshot = (jobs: ReturnType<typeof job>[]) =>
    collectRun(
      (p) => (p.includes("/jobs?") ? { total_count: jobs.length, jobs } : run()),
      "repos/matchwire/matchwire",
      "main",
      "harness-tests.yml",
      run(),
      now,
      36,
      true,
    );
  for (const jobs of [
    [start, mcp, ui],
    [ui, start, mcp],
    [mcp, ui, start],
  ])
    expect(snapshot(jobs).state).toBe("success");
  for (const producer of [mcp, ui]) {
    const other = producer === mcp ? ui : mcp;
    for (const conclusion of ["failure", "skipped", "cancelled"]) {
      const broken = { ...producer, conclusion };
      expect(snapshot([start, broken, other]).state).toBe("unmeasured");
      expect(snapshot([other, broken, start]).state).toBe("unmeasured");
      expect(snapshot([broken, other, start]).state).not.toBe("success");
    }
    expect(snapshot([start, other]).state).toBe("unmeasured");
    expect(snapshot([other, start]).state).toBe("unmeasured");
  }
});

const enrichedFixture = () => {
  const full = nativeJob({
    ...job(),
    started_at: new Date(midnight).toISOString(),
    completed_at: new Date(now).toISOString(),
  });
  let response: unknown = full;
  const calls: string[] = [];
  const read: Get = (path) => {
    calls.push(path);
    if (path.endsWith("/jobs/10")) {
      if (response instanceof Error) throw response;
      return response;
    }
    return path.includes("/jobs?") ? { total_count: 1, jobs: [{ ...full, steps: [] }] } : get(path);
  };
  const request = async (url: string | URL | Request) =>
    String(url).startsWith("https://api.github.com/")
      ? new Response(null, { status: 302, headers: { location: "https://fixture.invalid/log" } })
      : new Response(log().toString());
  const acquire = (
    observation: ReturnType<typeof dailyObservation>,
    only?: readonly string[],
    reader = observation.get,
  ) =>
    httpDailyPublications(
      reader,
      "fixture",
      7,
      1,
      "main",
      undefined,
      undefined,
      request,
      undefined,
      { ...observation, only, complete() {} },
    );
  return {
    full,
    calls,
    read,
    acquire,
    respond(value: unknown) {
      response = value;
    },
  };
};
test("C1/C3: verified terminal enrichment is shared across passes but not invocations", async () => {
  const f = enrichedFixture(),
    observation = dailyObservation(f.read);
  expect(await f.acquire(observation, [DAILY_JOB])).toHaveLength(1);
  expect(await f.acquire(observation)).toHaveLength(1);
  expect(f.calls.filter((p) => p.endsWith("/jobs/10"))).toHaveLength(1);
  expect(f.calls.filter((p) => p.includes("/jobs?"))).toHaveLength(1);
  expect(await f.acquire(dailyObservation(f.read))).toHaveLength(1);
  expect(f.calls.filter((p) => p.endsWith("/jobs/10"))).toHaveLength(2);
});
test.each([
  // One refusal per reason the read can end with: unreadable, unbound, no steps, and no answer.
  { steps: null },
  { id: 11 },
  { steps: [] },
  null,
])("C2: invalid enrichment cannot hide a later valid response: %j", async (patch) => {
  const f = enrichedFixture(),
    observation = dailyObservation(f.read);
  f.respond(patch ? { ...f.full, ...patch } : new Error("network"));
  await expect(f.acquire(observation, [DAILY_JOB])).rejects.toThrow("receipt-metadata-unavailable");
  f.respond(f.full);
  expect(await f.acquire(observation)).toHaveLength(1);
  expect(await f.acquire(observation)).toHaveLength(1);
  expect(f.calls.filter((p) => p.endsWith("/jobs/10"))).toHaveLength(2);
});
test.each([{ head_sha: "c".repeat(40) }, { head_branch: "other" }])(
  "C3: a contradictory consumer cannot borrow verified enrichment: %j",
  async (patch) => {
    const f = enrichedFixture(),
      observation = dailyObservation(f.read);
    await f.acquire(observation);
    const changed: Get = (path) =>
      path.includes("/attempts/") && !path.includes("/jobs?")
        ? { ...run(), ...patch }
        : observation.get(path);
    await expect(f.acquire(observation, undefined, changed)).rejects.toThrow();
  },
);

test.each([{ name: DIAGNOSIS_JOB }, { id: 11 }, { run_attempt: 2 }, { conclusion: "failure" }])(
  "C3: contradictory listed publisher cannot borrow enrichment: %j",
  async (patch) => {
    const f = enrichedFixture(),
      observation = dailyObservation(f.read);
    await f.acquire(observation);
    const changed: Get = (path) =>
      path.includes("/jobs?")
        ? { total_count: 1, jobs: [{ ...f.full, steps: [], ...patch }] }
        : observation.get(path);
    await expect(f.acquire(observation, undefined, changed)).rejects.toThrow();
  },
);

test("C3: copy-origin and sibling enrichment share authenticated bindings across passes", async () => {
  const f = copiedFixture();
  const full = [...f.originals, ...f.copies].map(nativeJob);
  for (const j of [...f.originals, ...f.copies]) j.steps = [];
  const calls: number[] = [];
  const read: Get = (path) => {
    const direct = path.match(/\/actions\/jobs\/(\d+)$/);
    if (!direct) return f.read(path);
    const id = Number(direct[1]);
    calls.push(id);
    return full.find((j) => j.id === id);
  };
  let logPath = "";
  const request: typeof fetch = async (input) => {
    if (String(input).startsWith("https://api.github.com/")) {
      logPath = String(input);
      return new Response(null, {
        status: 302,
        headers: { location: "https://fixture.invalid/log" },
      });
    }
    return new Response(new Uint8Array(f.download(logPath)));
  };
  const observation = dailyObservation(read);
  for (const only of [[DAILY_JOB], undefined]) {
    const result = await httpDailyReceipts(
      observation.get,
      "fixture",
      7,
      2,
      "main",
      undefined,
      undefined,
      request,
      undefined,
      { ...observation, only, complete() {} },
    );
    expect(result).toEqual(only ? f.receipts.slice(0, 1) : f.receipts);
  }
  expect([...calls].sort()).toEqual(full.map((j) => j.id).sort());
});
