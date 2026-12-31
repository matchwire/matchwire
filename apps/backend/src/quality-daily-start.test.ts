import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import fc from "fast-check";
import {
  admissionListing,
  classifyAdmission,
  dailyRuns,
  dailyReservation,
} from "@matchwire/evals/quality-collection";
import { hash } from "@matchwire/evals/quality-artifacts";
import { producerPurposes } from "@matchwire/evals/quality-purposes";

// The CLI's module graph is evaluated once, here at module scope, and each case
// re-evaluates only the entry `quality-daily-cli`: a `?testcase=` query gives it
// a fresh module id whose static imports resolve to the cached graph. Resetting
// the module registry between cases would re-evaluate the whole graph — every
// zod schema and closure in `testing/*` and the evals sources — and drop the
// previous copy as garbage, 20–50 MB a case that V8 collects only when the heap
// reaches its growth threshold, so one fork reads as several hundred MB to
// 1.5 GB of heap under load while retaining almost none of it. The two mocks
// therefore live at module scope as well: a case swaps the handler the mocked
// `tmpdir` and `execFileSync` delegate to, never the module identity.
let currentRoot = "";
let currentExec: (cmd: string, args: string[], options: { timeout: number }) => string = () => {
  throw new Error("execFileSync handler unset");
};
vi.doMock("node:os", () => ({ tmpdir: () => currentRoot }));
vi.doMock("node:child_process", () => ({
  execFileSync: (cmd: string, args: string[], options: { timeout: number }) =>
    currentExec(cmd, args, options),
}));
const { START_REFUSALS } = await import("./testing/quality-daily-start");
await import("./testing/quality-daily");
await import("./testing/quality-collection-transport");
await import("./testing/quality-diagnosis-checkpoint");
let testcase = 0;

const base = Date.UTC(2020, 0, 10, 15),
  sha = "a".repeat(40);
const run = (id: number, attempt = 1) => ({
  id,
  run_attempt: attempt,
  path: ".github/workflows/harness-tests.yml",
  event: "workflow_dispatch",
  head_branch: "main",
  head_sha: sha,
  status: "completed" as const,
  conclusion: "success" as const,
  created_at: new Date(base - (id - 1) * 86400000 - 1000).toISOString(),
  updated_at: new Date(base - 1000).toISOString(),
  repository: { full_name: "matchwire/matchwire" },
});
const job = (id: number, index = 0) => ({
  id: id * 1000 + index,
  run_id: id,
  run_attempt: 1,
  name: index === 0 ? "Quality daily MCP" : "Harness tests",
  status: "completed",
  conclusion: "success",
  steps: [],
});

// What an incomplete start prints beside `dailyStart`, `requests` and `partial`, per fault.
// The keys are the line's whole remaining key set: a row without `cause` pins its absence.
const none = { failedReads: 0 };
const limit = { reason: "deadline", cause: "limit", ...none };
const unclassified = { phase: "classification", reason: "history-incomplete", ...none };
const refused = (phase: string, refusal: string) => ({
  phase,
  reason: "read-failed",
  cause: "refusal",
  refusal,
  ...none,
});
const misshapen = (shape: string) => ({
  phase: "current",
  reason: "read-failed",
  cause: "shape",
  shape,
  ...none,
});
const unread = (kind: string, status: number | "unknown") => ({
  phase: "current",
  reason: "read-failed",
  cause: "read",
  failedReads: 1,
  lastFailedRead: { operation: "metadata", kind, status, request: 1 },
});
const incompleteLines: Record<string, Record<string, unknown>> = {
  none: { phase: "classification", reason: "request-budget", cause: "limit", ...none },
  before: { phase: "current", ...limit },
  first: { phase: "current", ...limit },
  middle: { phase: "classification", ...limit },
  last: { phase: "classification", ...limit },
  transport: unread("http", 502),
  "transport-bare": unread("transport", "unknown"),
  timeout: unread("timeout", "unknown"),
  parse: unread("parse", "unknown"),
  "listing-failed": {
    phase: "classification",
    reason: "history-incomplete",
    failedReads: 1,
    lastFailedRead: { operation: "listing", kind: "http", status: 503, request: 4 },
  },
  unknown: unclassified,
  "unknown-conclusion": unclassified,
  "queued-daily-with-started-diagnosis": unclassified,
  "jobless-queued": unclassified,
  empty: refused("current", "daily-job-binding"),
  "jobs-binding": refused("current", "jobs-mismatch"),
  id: misshapen("id"),
  run_attempt: misshapen("run_attempt"),
  path: misshapen("path"),
  event: misshapen("event"),
  "event-mismatch": refused("current", "current-binding"),
  repository: misshapen("repository.full_name"),
  head_branch: misshapen("head_branch"),
  head_sha: refused("current", "current-binding"),
  "listed-sha": refused("listing", "current-binding"),
  "listed-attempt": refused("listing", "current-binding"),
  "listed-event": refused("listing", "current-binding"),
  unlisted: refused("current", "unlisted"),
};

test("A9: the names an incomplete start may print are this list and no other", () => {
  expect(START_REFUSALS).toEqual([
    "current-binding",
    "daily-start-owner",
    "daily-job-binding",
    "download-redirect",
    "download-status",
    "download-body",
    "download-size",
    "jobs-changed",
    "jobs-mismatch",
    "jobs-incomplete",
    "admission-duplicate",
    "admission-scope",
    "purpose-catalog",
  ]);
});

test.each([
  ...[1, 10, 100, 195, 196, 300].map((n) => ({ n, fault: "none" })),
  { n: 1, fault: "attempt-later" },
  { n: 1, fault: "attempt-earlier" },
  { n: 2, fault: "same-day" },
  { n: 2, fault: "skipped-daily" },
  { n: 1, fault: "rerun" },
  { n: 1, fault: "jobless" },
  { n: 2, fault: "jobless-same-day" },
  ...[
    "before",
    "first",
    "middle",
    "last",
    "remaining",
    "transport",
    "transport-bare",
    "timeout",
    "parse",
    "listing-failed",
    "unlisted",
    "unknown",
    "unknown-conclusion",
    "queued-diagnosis",
    "queued-recovery",
    "queued-daily-with-started-diagnosis",
    "empty",
    "jobless-queued",
    "jobs-binding",
    "jobs-pages",
    "id",
    "run_attempt",
    "path",
    "event",
    "event-mismatch",
    "repository",
    "head_branch",
    "head_sha",
    "listed-sha",
    "listed-attempt",
    "listed-event",
  ].map((fault) => ({ n: 1, fault })),
])("A3–A5/A8: actual start n=$n fault=$fault", async ({ n, fault }) => {
  const root = mkdtempSync(join(tmpdir(), "daily-start-test-"));
  const argv = process.argv,
    exit = process.exitCode;
  let time = base,
    clockReads = 0;
  const requests: { path: string; timeout: number }[] = [];
  const output = join(root, "output");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(Date, "now").mockImplementation(() =>
    fault === "before" && clockReads++ > 0 ? base + 120000 : time,
  );
  // An unlisted exception: the start's own directory cannot be made, and the system's
  // message names the path.
  currentRoot = fault === "unlisted" ? join(root, "secret-sentinel") : root;
  const refusedRead = (status: string) =>
    Object.assign(new Error("secret-sentinel"), {
      stdout: '{"message":"secret-sentinel"}',
      stderr: `gh: secret-sentinel${status}\n`,
    });
  currentExec = (_cmd, args, options) => {
    const path = args[1]!;
    requests.push({ path, timeout: options.timeout });
    time += fault === "remaining" && requests.length > 3 ? 1 : 10;
    if (({ first: 1, middle: 3, last: 4 } as Record<string, number>)[fault] === requests.length)
      time = base + 120000;
    if (fault === "remaining" && requests.length === 3) time = base + 119980;
    if (fault === "transport") throw refusedRead(" (HTTP 502)");
    if (fault === "transport-bare") throw refusedRead("");
    if (fault === "timeout")
      throw Object.assign(new Error("spawnSync gh ETIMEDOUT secret-sentinel"), {
        code: "ETIMEDOUT",
        signal: "SIGTERM",
        stderr: "",
      });
    if (fault === "parse") return "<html>secret-sentinel (HTTP 500)</html>";
    if (fault === "listing-failed" && path.includes("event=schedule"))
      throw refusedRead(" (HTTP 503)");
    let response: unknown;
    if (path.includes("/workflows/")) {
      const query = new URL(`https://example.test/${path}`).searchParams,
        page = Number(query.get("page"));
      const rows =
        query.get("event") === "schedule"
          ? fault.startsWith("jobless")
            ? [50, 51].map((id) => ({
                ...run(id),
                event: "schedule",
                ...(fault === "jobless-queued" && id === 50
                  ? { status: "queued", conclusion: null }
                  : { conclusion: "cancelled" }),
              }))
            : fault === "listed-event"
              ? [{ ...run(1), event: "schedule" }]
              : []
          : Array.from({ length: fault === "listed-event" ? 0 : n }, (_, i) => ({
              ...run(i + 1, fault === "rerun" ? 2 : 1),
              ...(["same-day", "jobless-same-day"].includes(fault)
                ? { created_at: run(1).created_at }
                : {}),
              ...(fault === "listed-sha" ? { head_sha: "b".repeat(40) } : {}),
              ...(fault === "listed-attempt" ? { run_attempt: 2 } : {}),
            }));
      response = {
        total_count: rows.length,
        workflow_runs: rows.slice((page - 1) * 100, page * 100),
      };
    } else if (path.includes("/jobs?")) {
      const id = Number(path.split("/runs/")[1]!.split("/")[0]);
      const rows =
        fault === "empty" || (fault.startsWith("jobless") && id >= 50)
          ? []
          : Array.from({ length: fault === "jobs-pages" ? 101 : 1 }, (_, i) => ({
              ...job(id, i),
              run_attempt: Number(path.split("/attempts/")[1]!.split("/")[0]),
              ...(fault === "unknown" ? { status: "queued", conclusion: null } : {}),
              ...(fault === "unknown-conclusion" ? { conclusion: null } : {}),
              ...(["queued-diagnosis", "queued-recovery"].includes(fault)
                ? { status: "in_progress", conclusion: null }
                : {}),
              ...(fault === "skipped-daily" && id === 2 ? { conclusion: "skipped" } : {}),
              ...(fault === "queued-daily-with-started-diagnosis"
                ? { status: "queued", conclusion: null }
                : {}),
              ...(fault === "jobs-binding" ? { run_id: 99 } : {}),
            }));
      if (
        [
          "queued-diagnosis",
          "queued-recovery",
          "skipped-daily",
          "queued-daily-with-started-diagnosis",
        ].includes(fault)
      )
        rows.push({
          ...job(id, 1),
          name: fault === "queued-recovery" ? "Quality daily recovery" : "Quality diagnosis start",
          status: fault === "queued-daily-with-started-diagnosis" ? "in_progress" : "queued",
          conclusion: null,
        });
      const page = Number(new URL(`https://example.test/${path}`).searchParams.get("page"));
      response = { total_count: rows.length, jobs: rows.slice((page - 1) * 100, page * 100) };
    } else
      response = {
        ...run(1, fault === "rerun" ? 2 : 1),
        ...({
          id: { id: 2 },
          run_attempt: { run_attempt: 2 },
          path: { path: "other" },
          event: { event: "push" },
          "event-mismatch": { event: "schedule" },
          repository: { repository: { full_name: "other/repo" } },
          head_branch: { head_branch: "other" },
          head_sha: { head_sha: "b".repeat(40) },
          // The attempt endpoint states the run's creation a second off the listing's
          // 14:59:59Z; a second later is the next JST day.
          "attempt-later": { created_at: new Date(base).toISOString() },
          "attempt-earlier": { created_at: new Date(base - 2000).toISOString() },
        }[fault] ?? {}),
      };
    return JSON.stringify(response);
  };
  for (const [key, value] of Object.entries({
    GITHUB_REPOSITORY: "matchwire/matchwire",
    GITHUB_RUN_ID: "1",
    GITHUB_RUN_ATTEMPT: fault === "rerun" ? "2" : "1",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_SHA: sha,
    GITHUB_REF_NAME: "main",
    GITHUB_JOB: "quality-daily",
    GITHUB_OUTPUT: output,
  }))
    vi.stubEnv(key, value);
  const success =
    n <= 196 &&
    [
      "none",
      "remaining",
      "jobs-pages",
      "same-day",
      "rerun",
      "queued-diagnosis",
      "queued-recovery",
      "skipped-daily",
      "jobless",
      "jobless-same-day",
      "attempt-later",
      "attempt-earlier",
    ].includes(fault);
  try {
    process.argv = ["node", "quality-daily-cli.ts", "start"];
    process.exitCode = 0;
    const imported = import(
      /* @vite-ignore */ `./testing/quality-daily-cli?testcase=${++testcase}`
    );
    if (success) {
      await imported;
      expect(process.exitCode).toBe(0);
      expect(log).not.toHaveBeenCalled();
      const lines = readFileSync(output, "utf8");
      expect(lines).toContain(
        `start=${!["same-day", "jobless-same-day", "rerun"].includes(fault)}`,
      );
      const payload = JSON.parse(
        readFileSync(
          lines
            .split("\n")
            .find((l) => l.startsWith("file="))!
            .slice(5),
          "utf8",
        ),
      ).payload;
      const start = payload.start;
      expect(start.day).toBe("2020-01-10");
      expect(payload.explored).toEqual(
        start.start ? { proposal: { sha, day: "2020-01-10", runId: 1 } } : {},
      );
      if (fault === "skipped-daily") expect(start.selection).toBe("recently-changed");
    } else {
      await imported.catch((error) => expect(error.message).toBe("daily-start-incomplete"));
      expect(process.exitCode).toBe(1);
      if (existsSync(output)) {
        const lines = readFileSync(output, "utf8");
        expect(lines).toContain("start=false");
        const file = lines
          .split("\n")
          .find((line) => line.startsWith("file="))!
          .slice(5);
        const partial = JSON.parse(readFileSync(file, "utf8")).payload;
        expect(partial.start).toBeUndefined();
        expect(partial.explored).toEqual({});
      }
      expect(log).toHaveBeenCalledTimes(1);
      const line = JSON.parse(log.mock.calls[0]![0]);
      const expected = incompleteLines[fault]!;
      expect(line).toMatchObject(expected);
      expect(Object.keys(line).sort()).toEqual(
        [...new Set(["dailyStart", "requests", "partial", ...Object.keys(expected)])].sort(),
      );
      if (expected.lastFailedRead) expect(line.lastFailedRead).toEqual(expected.lastFailedRead);
      expect(JSON.stringify(log.mock.calls)).not.toContain("secret-sentinel");
      expect(JSON.stringify(log.mock.calls)).not.toContain("html");
      expect(JSON.stringify(log.mock.calls)).not.toContain("start=true");
      expect(JSON.parse(log.mock.calls[0]![0])).toMatchObject({
        dailyStart: "incomplete",
        requests: requests.length,
      });
    }
    expect(requests.length).toBeLessThanOrEqual(200);
    if (fault === "none") expect(requests.length).toBe(Math.min(200, n + Math.ceil(n / 100) + 2));
    if (fault === "none") {
      expect(time - base).toBe(requests.length * 10);
      expect(requests.filter((r) => r.path.includes("/workflows/")).length).toBe(
        Math.ceil(n / 100) + 1,
      );
      expect(requests.filter((r) => r.path.includes("/jobs?")).length).toBe(
        requests.length - Math.ceil(n / 100) - 2,
      );
    }
    if (fault === "before") expect(requests).toHaveLength(0);
    if (fault === "remaining") expect(requests.slice(3).map((r) => r.timeout)).toEqual([20]);
    else expect(requests.every((r) => r.timeout === 30000)).toBe(true);
  } finally {
    process.argv = argv;
    process.exitCode = exit;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  }
});

const older = "b".repeat(40),
  gone = "c".repeat(40);
async function pairedStart(fault: string, total = 3) {
  const explored = {
    proposal: { sha: older, day: "2020-01-09", runId: 2 },
    chat: { sha: older, day: "2020-01-08", runId: 3 },
    interview: {
      sha: fault === "gone-sha" ? gone : older,
      day: "2020-01-09",
      runId: 2,
    },
  };
  const root = mkdtempSync(join(tmpdir(), "daily-start-paired-"));
  const argv = process.argv,
    exit = process.exitCode;
  let time = base,
    failedDownload = 0;
  const requests: string[] = [];
  const output = join(root, "output");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(Date, "now").mockImplementation(() => time);
  // Run 1 is the current one; every run past the third shares the third's day.
  const rows = Array.from({ length: total }, (_, i) => ({
    ...run(Math.min(i + 1, 3)),
    id: i + 1,
    ...(fault === "least-recently-explored" && i === 2 ? { created_at: run(2).created_at } : {}),
  }));
  const source = {
    repo: "matchwire/matchwire",
    branch: "main",
    workflow: "harness-tests.yml",
    runId: 2,
    attempt: 1,
    jobId: 2000,
    sha,
  };
  const envelope = Buffer.from(
    JSON.stringify({
      version: 1,
      kind: "quality-checkpoint",
      source,
      payload: {
        dailyAdmission: {
          version: 1,
          source,
          observedAt: new Date(base - 86400000).toISOString(),
          scope: {
            repo: source.repo,
            branch: "main",
            workflow: source.workflow,
            events: ["workflow_dispatch", "schedule"],
          },
          ranges: [],
          entries: [],
          missing: [],
        },
        ...(fault === "unrestored-map" ? {} : { explored }),
      },
    }),
  );
  const receipt = {
    id: 42,
    digest: hash(envelope),
    kind: "quality-checkpoint",
    source,
  };
  const chatPaths: readonly string[] = producerPurposes("ui")[0]!.paths;
  const [interviewOnly] = producerPurposes("ui")
    .find((p) => p.id === "interview")!
    .paths.filter((path) => !chatPaths.includes(path));
  const listing = (edited: boolean) => ({
    truncated: fault === "truncated",
    tree: producerPurposes("ui")
      .flatMap((p) => [...p.paths])
      .map((path) => ({
        path,
        type: "blob",
        sha: edited && path === interviewOnly ? "edited" : `blob:${path}`,
      })),
  });
  currentRoot = root;
  currentExec = (_cmd, args) => {
    const path = args[1]!;
    requests.push(path);
    time += 10;
    let response: unknown;
    if (path.includes("/git/trees/")) {
      const at = path.split("/git/trees/")[1]!.split("?")[0]!;
      if (fault === "deadline") time = base + 120000;
      if (fault === "tree-failed" || at === gone) throw new Error("HTTP 404");
      response = listing(fault === "changed" && at === sha);
    } else if (path.includes("/workflows/")) {
      const query = new URL(`https://example.test/${path}`).searchParams,
        page = Number(query.get("page"));
      // A failed download is swallowed by the restore; an unreadable schedule listing
      // leaves the start incomplete so that its line shows what the wrapper counted.
      if (fault.startsWith("download-") && query.get("event") === "schedule")
        throw Object.assign(new Error("secret-sentinel"), { stderr: "(HTTP 503)" });
      const listed = query.get("event") === "schedule" ? [] : rows;
      response = {
        total_count: listed.length,
        workflow_runs: listed.slice((page - 1) * 100, page * 100),
      };
    } else if (path.includes("/artifacts?"))
      response = {
        total_count: 1,
        artifacts: [
          {
            id: 42,
            name: "quality-checkpoint-2-1-2000.json",
            size_in_bytes: envelope.length,
            expired: false,
            expires_at: new Date(base + 86400000).toISOString(),
            digest: receipt.digest,
            workflow_run: {
              id: 2,
              head_sha: sha,
              head_branch: "main",
              repository_id: 1,
              head_repository_id: 1,
            },
          },
        ],
      };
    else if (path.includes("/jobs?")) {
      const id = Number(path.split("/runs/")[1]!.split("/")[0]);
      response = {
        total_count: 2,
        jobs: [
          {
            ...job(id),
            name: "Quality daily start",
            steps:
              id === 2 && fault !== "unrestored"
                ? [
                    {
                      number: 1,
                      name: "Record daily admission receipt",
                      status: "completed",
                      conclusion: "success",
                    },
                  ]
                : [],
          },
          job(id, 1),
        ],
      };
    } else if (path === "repos/matchwire/matchwire") response = { id: 1 };
    else response = rows.find((r) => r.id === Number(path.split("/runs/")[1]!.split("/")[0]));
    return JSON.stringify(response);
  };
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(url);
    const api = url.startsWith("https://api.github.com/"),
      zip = url.endsWith("/zip");
    const failure = (
      {
        "download-log-api": api && new Response("secret-sentinel", { status: 503 }),
        "download-log-redirect": !api && new Response("secret-sentinel", { status: 404 }),
        "download-artifact-api": api && zip && new TypeError("secret-sentinel"),
        "download-artifact-redirect":
          !api && zip && new DOMException("secret-sentinel", "TimeoutError"),
      } as Record<string, false | Response | Error>
    )[fault];
    if (failure) {
      failedDownload = requests.length;
      if (failure instanceof Response) return failure;
      throw failure;
    }
    if (url.startsWith("https://api.github.com/"))
      return new Response(null, {
        status: 302,
        headers: {
          location: url.replace("https://api.github.com/", "https://download.example.test/"),
        },
      });
    return new Response(
      url.endsWith("/logs") ? JSON.stringify({ dailyAdmissionReceipt: 1, receipt }) : envelope,
    );
  });
  for (const [key, value] of Object.entries({
    GITHUB_REPOSITORY: "matchwire/matchwire",
    GITHUB_RUN_ID: "1",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_SHA: sha,
    GITHUB_REF_NAME: "main",
    GITHUB_JOB: "quality-daily-start",
    GITHUB_OUTPUT: output,
    GH_TOKEN: "token",
  }))
    vi.stubEnv(key, value);
  try {
    process.argv = ["node", "quality-daily-cli.ts", "start"];
    process.exitCode = 0;
    await import(/* @vite-ignore */ `./testing/quality-daily-cli?testcase=${++testcase}`);
    const lines = readFileSync(output, "utf8");
    const payload = JSON.parse(
      readFileSync(
        lines
          .split("\n")
          .find((l) => l.startsWith("file="))!
          .slice(5),
        "utf8",
      ),
    ).payload;
    return {
      exitCode: process.exitCode,
      started: lines.includes("start=true"),
      incomplete: log.mock.calls.length,
      logged: JSON.stringify(log.mock.calls),
      failedDownload,
      payload,
      requests,
      trees: requests.filter((path) => path.includes("/git/trees/")),
    };
  } finally {
    process.argv = argv;
    process.exitCode = exit;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  }
}
const tree = (at: string) => `repos/matchwire/matchwire/git/trees/${at}?recursive=1`;

test.each([
  {
    fault: "changed",
    ui: "interview",
    reason: "changed-since-explored",
    trees: [sha, older],
  },
  { fault: "no-change", ui: "chat", reason: "no-change", trees: [sha, older] },
  {
    fault: "tree-failed",
    ui: "chat",
    reason: "changes-unreadable",
    trees: [sha],
  },
  {
    fault: "truncated",
    ui: "chat",
    reason: "changes-unreadable",
    trees: [sha],
  },
  {
    fault: "gone-sha",
    ui: "chat",
    reason: "changes-unreadable",
    trees: [sha, older, gone],
  },
  { fault: "deadline", ui: "chat", reason: "changes-unreadable", trees: [sha] },
  {
    fault: "least-recently-explored",
    ui: "chat",
    reason: "least-recently-explored",
    trees: [],
  },
  { fault: "unrestored", ui: "chat", reason: "day-rotation", trees: [] },
  { fault: "unrestored-map", ui: "chat", reason: "unexplored", trees: [] },
])(
  "a paired start chooses the UI purpose and never fails on its trees ($fault)",
  async ({ fault, ui, reason, trees }) => {
    const result = await pairedStart(fault);
    expect(result).toMatchObject({ exitCode: 0, started: true, incomplete: 0 });
    const start = result.payload.start;
    // The restored map was written before the weekly rows existed, so this start is the
    // first weekly turn; with no payload restored at all, the day count names the daily row.
    const mcp =
      fault === "unrestored"
        ? { purpose: "proposal", reason: "sole-purpose" }
        : { purpose: "disclosure-authority", reason: "unexplored" };
    expect(start).toMatchObject({
      version: 3,
      start: true,
      day: "2020-01-10",
      selection:
        fault === "least-recently-explored" ? "least-recently-explored" : "recently-changed",
      purpose: mcp.purpose,
      trials: [
        { producer: "mcp", ...mcp },
        { producer: "ui", purpose: ui, reason },
      ],
    });
    expect(result.trees).toEqual(trees.map(tree));
    // The start it wrote is one its own readers accept, and it stamps what it reserved.
    const { startSchema } = await import("./testing/quality-daily");
    expect(startSchema.safeParse(start).success).toBe(true);
    const stamp = { sha, day: "2020-01-10", runId: 1 };
    expect(result.payload.explored).toMatchObject({
      [mcp.purpose]: stamp,
      [ui]: stamp,
    });
    // The daily MCP row keeps the stamp it was restored with.
    if (!fault.startsWith("unrestored"))
      expect(result.payload.explored.proposal).toEqual({ sha: older, day: "2020-01-09", runId: 2 });
    if (!fault.startsWith("unrestored"))
      expect(result.payload.explored[ui === "chat" ? "interview" : "chat"].sha).not.toBe(sha);
  },
);

test.each([
  { fault: "download-log-api", kind: "http", status: 503, operation: "log-api" },
  { fault: "download-log-redirect", kind: "http", status: 404, operation: "log-redirect" },
  {
    fault: "download-artifact-api",
    kind: "transport",
    status: "unknown",
    operation: "artifact-api",
  },
  {
    fault: "download-artifact-redirect",
    kind: "timeout",
    status: "unknown",
    operation: "artifact-redirect",
  },
])(
  "a failed download is counted under the collector's name for it ($fault)",
  async ({ fault, kind, status, operation }) => {
    const result = await pairedStart(fault);
    expect(result).toMatchObject({ exitCode: 1, started: false, incomplete: 1 });
    const line = JSON.parse(JSON.parse(result.logged)[0][0]);
    expect(line).toMatchObject({
      phase: "classification",
      reason: "history-incomplete",
      failedReads: 2,
    });
    expect(line.lastFailedRead).toEqual({
      operation,
      kind,
      status,
      request: result.failedDownload,
    });
    expect(line.cause).toBeUndefined();
    expect(result.logged).not.toContain("secret-sentinel");
  },
);

test("a start with too few requests left for its trees still starts", async () => {
  // Measure what the start spends before its trees, then leave exactly one request.
  const measured = await pairedStart("no-change", 150);
  expect(measured.trees).toHaveLength(2);
  const beforeTrees = measured.requests.length - measured.trees.length;
  const starved = await pairedStart("no-change", 150 + 199 - beforeTrees);
  expect(starved).toMatchObject({ exitCode: 0, started: true, incomplete: 0 });
  expect(starved.requests).toHaveLength(200);
  expect(starved.trees).toEqual([tree(sha)]);
  expect(starved.payload.start.trials[1]).toMatchObject({
    purpose: "chat",
    reason: "changes-unreadable",
  });
});

test("A6: full classified histories preserve JST days and rotation across reruns, gaps and excluded modes", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          day: fc.integer({ min: 0, max: 9 }),
          offset: fc.integer({ min: -1000, max: 1000 }),
          mode: fc.constantFrom("daily", "recovery", "proof"),
          attempt: fc.integer({ min: 1, max: 4 }),
        }),
        { maxLength: 20 },
      ),
      fc.integer({ min: 1, max: 3 }),
      (history, attempt) => {
        const rows = [
          run(1, attempt),
          ...history.map((r, i) => ({
            ...run(i + 2, r.attempt),
            created_at: new Date(base - r.day * 86400000 + r.offset).toISOString(),
            event: i % 2 ? "schedule" : "workflow_dispatch",
          })),
        ];
        const get = (path: string) => {
          if (path.includes("/workflows/")) {
            const event = new URL(`https://example.test/${path}`).searchParams.get("event"),
              matches = rows.filter((r) => r.event === event);
            return { total_count: matches.length, workflow_runs: matches };
          }
          const id = Number(path.split("/runs/")[1]!.split("/")[0]),
            mode = history[id - 2]?.mode ?? "daily";
          return {
            total_count: 1,
            jobs: [
              {
                ...job(id),
                name:
                  mode === "daily"
                    ? "Quality daily MCP"
                    : mode === "recovery"
                      ? "Quality daily recovery"
                      : "Quality actor exploration",
              },
            ],
          };
        };
        const selected = dailyRuns(get, "main", false, false, base + 1000, true);
        const source = {
          repo: "matchwire/matchwire",
          branch: "main",
          workflow: "harness-tests.yml",
          runId: 1,
          attempt,
          jobId: 1000,
          sha,
        };
        const cold = classifyAdmission(get, admissionListing(get, source, base + 1000));
        const warm = classifyAdmission(
          get,
          admissionListing(get, source, base + 1000),
          cold.checkpoint,
        );
        expect(cold.complete).toBe(true);
        expect(warm.complete).toBe(true);
        expect(new Set(cold.selected.map((r) => r.id))).toEqual(new Set(selected.map((r) => r.id)));
        expect(new Set(warm.selected.map((r) => r.id))).toEqual(new Set(selected.map((r) => r.id)));
        const day = (stamp: string) =>
          new Date(Date.parse(stamp) + 9 * 3600000).toISOString().slice(0, 10);
        const days = new Set(
          history.flatMap((r, i) => (r.mode === "daily" ? [day(rows[i + 1]!.created_at)] : [])),
        );
        expect(dailyReservation(rows[0]!, selected)).toMatchObject({
          start: attempt === 1 && !days.has(day(rows[0]!.created_at)),
          day: day(rows[0]!.created_at),
          selection: days.size % 2 === 0 ? "recently-changed" : "least-recently-explored",
          purpose: "proposal",
          limits: { responses: 30, toolCalls: 100, milliseconds: 1800000 },
        });
      },
    ),
  );
});
