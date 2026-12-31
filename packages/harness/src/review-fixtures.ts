// Native transport fixtures shared by receipt and consumer acceptance tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { artifactName, hash, parseReceipt, MODEL_STEPS, UPLOAD_STEP } from "./review-receipt.ts";
export const commit = (n: number) => String(n).repeat(40);
export function historyKey(path: string) {
  const url = new URL(path, "https://api.github.com/");
  if (
    url.pathname.endsWith("/actions/workflows/90/runs") &&
    url.searchParams.get("event") === "workflow_run"
  ) {
    url.searchParams.delete("created");
    return `${url.pathname.slice(1)}${url.search}`;
  }
  return path;
}
// The history is asked in windows, and every fixture run started in the past:
// a window that opens after all of an answer's runs holds none of them.
export function historyAnswer<T>(path: string, answer: T): T {
  if (historyKey(path) === path) return answer;
  const lo = Date.parse(
    new URL(path, "https://api.github.com/").searchParams.get("created")?.split("..")[0] ?? "",
  );
  const rows = (answer as { workflow_runs?: { run_started_at?: string }[] }).workflow_runs ?? [];
  return rows.every((row) => Date.parse(row.run_started_at ?? "") < lo)
    ? ({ total_count: 0, workflow_runs: [] } as T)
    : answer;
}
export const repo = { id: 10, name: "example/repo" };
export const nativeRepo = { id: repo.id, full_name: repo.name };
export const diff = Buffer.from(
  "diff --git a/a.txt b/a.txt\nindex 7898192..6178079 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n",
);
// The same compare as GitHub renders it on another read: the `index` lines name
// the blobs with eight characters instead of seven, and nothing else changes.
export const longDiff = Buffer.from(
  diff.toString().replace("index 7898192..6178079", "index 78981922..61780796"),
);
assert(!longDiff.equals(diff));
export const patch = execFileSync("git", ["patch-id", "--stable"], {
  input: diff,
  encoding: "utf8",
  timeout: 150_000,
}).split(" ")[0];
assert(patch);
const side = (sha: string, ref: string) => ({ repo, sha, ref });
export const identity = {
  repo,
  pr: 7,
  head: side(commit(1), "feature/test"),
  base: side(commit(2), "main"),
  mergeBase: commit(3),
  diff: hash(diff),
  patch,
};
export const receipt = (run = 20) => ({
  version: 2,
  execution: "workflow_run",
  mode: "full",
  identity: structuredClone(identity),
  native: {
    workflow: 90,
    path: ".github/workflows/claude-review.yml",
    revision: commit(5),
    control: commit(5),
    run,
    attempt: 1,
    upstream: { run: run + 1000, attempt: 1 },
  },
  verdict: "PASS",
  selected: 1,
  outcome: "success",
  root: null,
});
export const now = receipt(30);
export const started = "2020-01-01T00:00:00Z",
  finished = "2020-01-01T00:01:00Z";
export function fixture() {
  const repository = structuredClone(nativeRepo);
  const calls: string[] = [],
    data = new Map(),
    receipts = new Map(),
    // Every POST to a status route, which no code path may make: the review
    // approval App is the status's one writer (ADR-0004).
    statuses: Record<string, string>[] = [],
    // Every status the run decided and handed on to that App.
    recorded: Record<string, string>[] = [];
  const pr = {
    number: 7,
    created_at: "2019-12-01T00:00:00Z",
    state: "open",
    draft: false,
    user: { type: "User" },
    labels: [] as { name: string }[],
    head: { ...identity.head, repo: repository },
    base: { ...identity.base, repo: repository },
  };
  data.set("repos/example/repo", repository);
  data.set("repos/example/repo/pulls/7", pr);
  data.set(`repos/example/repo/compare/${commit(2)}...${commit(1)}`, {
    merge_base_commit: { sha: commit(3) },
  });
  const list: Record<string, unknown>[] = [];
  const workflow =
    "repos/example/repo/actions/workflows/90/runs?event=workflow_run&per_page=100&page=1";
  data.set("repos/example/repo/actions/workflows/dco.yml", {
    id: 80,
    path: ".github/workflows/dco.yml",
    state: "active",
  });
  data.set(workflow, { total_count: 0, workflow_runs: list });
  function add(r = receipt(), start = started) {
    r = structuredClone(r);
    const source = {
      id: r.native.run + 1000,
      run_attempt: 1,
      workflow_id: 80,
      path: ".github/workflows/dco.yml",
      event: "pull_request",
      repository,
      head_repository: repository,
      head_sha: r.identity.head.sha,
      pull_requests: [{ number: r.identity.pr }],
      status: "completed",
      conclusion: "success",
      actor: { type: "User", login: "maintainer" },
    };
    data.set(`repos/example/repo/actions/runs/${source.id}`, source);
    data.set(`repos/example/repo/actions/runs/${source.id}/attempts/1`, structuredClone(source));
    const n = r.native;
    const run = {
      id: n.run,
      run_attempt: n.attempt,
      workflow_id: 90,
      path: n.path,
      event: "workflow_run",
      display_title: `Claude Review / PR ${r.identity.pr} / ${r.identity.head.sha} / DCO ${n.run + 1000}:1`,
      repository: repository,
      head_repository: repository,
      head_branch: "main",
      head_sha: n.control,
      pull_requests: [
        { number: 7, head: { sha: r.identity.head.sha }, base: { sha: r.identity.base.sha } },
      ],
      status: "completed",
      conclusion: "success" as string | null,
      run_started_at: start,
    };
    data.set(`repos/example/repo/actions/runs/${n.run}`, run);
    data.set(
      `repos/example/repo/actions/runs/${n.run}/attempts/${n.attempt}`,
      structuredClone(run),
    );
    list.push(run);
    data.get(workflow).total_count = list.length;
    const artifact = {
      id: n.run * 10,
      name: artifactName(n.run, n.attempt),
      expired: false,
      digest: `sha256:${"a".repeat(64)}`,
      size_in_bytes: 1000,
      created_at: "2020-01-01T00:00:30Z",
      workflow_run: {
        id: n.run,
        repository_id: 10,
        head_repository_id: 10,
        head_branch: "main",
        head_sha: n.control,
      },
    };
    data.set(`repos/example/repo/actions/runs/${n.run}/artifacts?per_page=100&page=1`, {
      total_count: 1,
      artifacts: [artifact],
    });
    data.set(`repos/example/repo/actions/artifacts/${artifact.id}`, artifact);
    const job = {
      id: n.run * 100,
      run_id: n.run,
      run_attempt: n.attempt,
      head_sha: run.head_sha,
      status: "completed",
      conclusion: "success",
      started_at: started,
      completed_at: finished,
      steps: [
        {
          name: UPLOAD_STEP,
          status: "completed",
          conclusion: "success",
          started_at: started,
          completed_at: finished,
        },
        { name: MODEL_STEPS[0], status: "completed", conclusion: "success" },
      ],
    };
    data.set(
      `repos/example/repo/actions/runs/${n.run}/attempts/${n.attempt}/jobs?per_page=100&page=1`,
      { total_count: 1, jobs: [job] },
    );
    receipts.set(artifact.id, r);
    return {
      run,
      artifact,
      job,
      root: { run: n.run, attempt: n.attempt, artifact: artifact.id, digest: "a".repeat(64) },
    };
  }
  // The DCO run `id` was started again: its newest record is `attempt`, and
  // the earlier attempts keep their own records. `change` alters the new one.
  function restart(id: number, attempt = 2, change: Record<string, unknown> = {}) {
    const path = `repos/example/repo/actions/runs/${id}`;
    const latest = { ...structuredClone(data.get(path)), run_attempt: attempt, ...change };
    data.set(path, latest);
    data.set(`${path}/attempts/${attempt}`, structuredClone(latest));
  }
  const current = add(now);
  current.run.status = "in_progress";
  current.run.conclusion = null;
  const t = {
    api: (path: string) => {
      calls.push(path);
      if (path === "repos/example/repo/issues/7")
        throw new Error("403 Resource not accessible by integration: issues:read unavailable");
      const key = historyKey(path);
      assert(data.has(key), `missing fixture ${key}`);
      return historyAnswer(path, structuredClone(data.get(key)));
    },
    diff: () => {
      calls.push("diff");
      return diff;
    },
    download: async (id: number) => {
      calls.push(`download:${id}`);
      assert(receipts.has(id));
      return parseReceipt(Buffer.from(JSON.stringify(receipts.get(id))));
    },
    mutate: (method: string, path: string, fields?: Record<string, string>) => {
      calls.push(`${method}:${path}`);
      if (method === "POST" && path.startsWith("repos/example/repo/statuses/")) {
        statuses.push({ sha: path.slice("repos/example/repo/statuses/".length), ...fields });
        return;
      }
      assert(
        (method === "DELETE" && path === "repos/example/repo/issues/7/labels/claude-approved") ||
          (method === "POST" && path === "repos/example/repo/issues/7/labels"),
        "mutation outside the label and status routes",
      );
      if (method === "DELETE") pr.labels = pr.labels.filter((l) => l.name !== "claude-approved");
      else pr.labels.push({ name: "claude-approved" });
    },
    recordStatus: (sha: string, fields: Record<string, string>) => {
      recorded.push({ sha, ...fields });
    },
  };
  return { t, data, receipts, calls, add, restart, current, pr, workflow, statuses, recorded };
}

// A `gh` that answers GETs the way GitHub answers a conditional read through
// gh: a 200 carries the body and a validator of it; the same validator sent
// back gets a 304 — headers only, exit 1. `raw` answers one path with exact
// bytes and an exit status instead. Every call is recorded with the validator
// it carried (null when it carried none). `dir` is the caller's own temp directory.
type Wire = { body?: string; etag?: string | null; raw?: string; exit?: number };
export type WireCall = { path: string; accept: string | null; condition: string | null };
export function conditionalGh(dir: string) {
  const answers = join(dir, "answers.json");
  const calls = join(dir, "calls.jsonl");
  const stub = join(dir, "conditional-gh.mjs");
  writeFileSync(
    stub,
    `import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const header = (name) => {
  const i = args.findIndex((arg, at) => args[at - 1] === "-H" && arg.toLowerCase().startsWith(name + ": "));
  return i < 0 ? null : args[i].slice(name.length + 2);
};
const path = args[1];
const accept = header("accept");
const condition = header("if-none-match");
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ path, accept, condition }) + "\\n");
const wire = JSON.parse(readFileSync(${JSON.stringify(answers)}, "utf8"))[(accept?.includes("diff") ? "diff " : "") + path];
if (wire === undefined) {
  process.stdout.write('HTTP/2.0 404 Not Found\\nContent-Type: application/json\\r\\n\\r\\n{"message":"Not Found"}');
  process.exitCode = 1;
} else if (wire.raw !== undefined) {
  process.stdout.write(wire.raw);
  process.exitCode = wire.exit ?? 0;
} else {
  const etag = wire.etag === undefined ? 'W/"' + createHash("sha256").update(wire.body).digest("hex") + '"' : wire.etag;
  if (etag !== null && condition === etag) {
    process.stdout.write("HTTP/2.0 304 Not Modified\\nEtag: " + etag + "\\r\\n\\r\\n");
    process.exitCode = 1;
  } else process.stdout.write("HTTP/2.0 200 OK\\n" + (etag === null ? "" : "Etag: " + etag + "\\r\\n") + "Content-Type: application/json\\r\\n\\r\\n" + wire.body);
}
`,
  );
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\nexec env NODE_OPTIONS= "${process.execPath}" "${stub}" "$@"\n`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const table: Record<string, Wire> = {};
  const flush = () => writeFileSync(answers, JSON.stringify(table));
  flush();
  return {
    env: {
      ...process.env,
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      GH_HOST: "github.com",
      GH_TOKEN: "fixture-token",
    } as NodeJS.ProcessEnv,
    /** Answer `path` (prefix `diff ` for the diff media type) from now on. */
    answer(path: string, wire: Wire | string) {
      table[path] = typeof wire === "string" ? { body: wire } : wire;
      flush();
    },
    /** The calls since the last `taken()`, oldest first. */
    taken(): WireCall[] {
      const lines = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
      writeFileSync(calls, "");
      return lines.filter(Boolean).map((line) => JSON.parse(line));
    },
  };
}
