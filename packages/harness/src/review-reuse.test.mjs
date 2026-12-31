// Behavioral contract of the existing publisher and its native receipt reader.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { delimiter } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  capture,
  carry,
  clearApproval,
  downloadReceipt,
  hash,
  JSON_LIMIT,
  latestPrior,
  newAttempt,
  parseReceipt,
  publish,
  publishWithRetry,
  readArchive,
  readAttempt,
  stripMarkers,
  UPLOAD_STEP,
  ZIP_LIMIT,
} from "./review-receipt.ts";

import {
  commit,
  diff,
  repo,
  identity,
  longDiff,
  receipt,
  now,
  fixture,
} from "./review-fixtures.ts";
import { GitHubReadError, responseFailure } from "./github-read.ts";
import { ACTION_PIN, BOT } from "./review-prepare.ts";
import {
  decide,
  guardWrites,
  postSummary,
  publishGuarded,
  recordStatuses,
  SUMMARY_MARKER,
} from "./review-reuse.mjs";
import { STATUS_OUTPUT } from "./approval-convention.mjs";
import { route, upstream } from "./review-trigger.ts";
import { repoRoot } from "./repo-root.mjs";

const SCRIPT = fileURLToPath(new URL("./review-reuse.mjs", import.meta.url));
function owned(t) {
  const dir = mkdtempSync(join(tmpdir(), "review-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function archive(dir, content = receipt(), extra = false) {
  const src = join(dir, "receipt.json");
  writeFileSync(src, JSON.stringify(content));
  const zip = join(dir, "receipt.zip");
  rmSync(zip, { force: true });
  if (extra) writeFileSync(join(dir, "extra"), "extra");
  execFileSync("zip", ["-q", zip, "receipt.json", ...(extra ? ["extra"] : [])], { cwd: dir });
  return readFileSync(zip);
}

test("A1: YAML preserves the action pin, read-only reviewer and upload-before-publisher; publish refuses without auth", () => {
  const doc = parse(
    readFileSync(join(repoRoot(), ".github", "workflows", "claude-review.yml"), "utf8"),
  );
  const steps = doc.jobs.review.steps;
  const models = steps.filter((s) => s.uses?.startsWith("anthropics/claude-code-action@"));
  assert.equal(models.length, 2);
  for (const m of models) {
    // One spelling the workflow cannot read: review-prepare.ts resolves the
    // action's checkout by ACTION_PIN and stops when the two differ.
    assert.equal(m.uses, `anthropics/claude-code-action@${ACTION_PIN}`);
    assert.doesNotMatch(m.with.claude_args, /Bash|Write/);
  }
  const upload = steps.find((s) => s.name === UPLOAD_STEP);
  assert.equal(upload.with["if-no-files-found"], "error");
  const publishIndex = steps.findIndex((s) => s.run === '"$REVIEW_REUSE" publish');
  assert(steps.indexOf(upload) < publishIndex);
  assert.equal(steps.filter((s) => s.run?.includes("--add-label")).length, 0);
  const noAuth = spawnSync(process.execPath, [SCRIPT, "publish"], {
    env: { ...process.env, REPO: repo.name, PR: "7", HAS_CLAUDE_AUTH: "false" },
    encoding: "utf8",
  });
  assert.equal(noAuth.status, 1);
  assert.match(noAuth.stderr, /missing review auth/);
});

test("YAML: the review decides before it removes, removes apart only without model auth, and hands the decided status on", () => {
  const doc = parse(
    readFileSync(join(repoRoot(), ".github", "workflows", "claude-review.yml"), "utf8"),
  );
  const { steps, outputs } = doc.jobs.review;
  const runs = (mode) => steps.filter((s) => s.run === `"$REVIEW_REUSE" ${mode}`);
  const [clear, ...moreClears] = runs("clear");
  const [decision, ...moreDecisions] = runs("decide");
  assert.deepEqual([moreClears, moreDecisions], [[], []]);
  // The removal that precedes no decision runs only where no review can run.
  assert.equal(clear.if, "env.HAS_CLAUDE_AUTH != 'true'");
  assert.equal(decision.if, "env.HAS_CLAUDE_AUTH == 'true'");
  assert.deepEqual([clear.id, decision.id], ["clear", "reuse"]);
  // Nothing else in the job removes the label or decides a status.
  assert.deepEqual(
    steps.filter((s) => /remove-label|statuses|labels/.test(s.run ?? "")),
    [],
  );
  // The model runs after the decision, and only when it did not carry.
  const first = steps.findIndex((s) => s.uses?.startsWith("anthropics/claude-code-action@"));
  assert(steps.indexOf(decision) < first);
  for (const s of steps.slice(steps.indexOf(decision) + 1, first))
    assert.match(s.if, /steps\.reuse\.outputs\.reuse != 'true'/, s.name);
  // The publication's status first, then the failure decided with a removal.
  assert.equal(
    outputs["written-status"],
    "${{ steps.publish.outputs.written-status || steps.reuse.outputs.written-status || steps.clear.outputs.written-status }}",
  );
  // The App writes that status after a review job that failed, too.
  assert.match(
    doc.jobs["approval-app"].if,
    /^!cancelled\(\) && needs\.review\.result != 'cancelled'/,
  );
});

test("approval commands require trusted context before any native operation", () => {
  for (const mode of ["clear", "decide", "publish"]) {
    const result = spawnSync(process.execPath, [SCRIPT, mode], {
      env: {
        ...process.env,
        REPO: repo.name,
        PR: "7",
        HAS_CLAUDE_AUTH: "true",
        REVIEW_CONTEXT: "",
      },
      encoding: "utf8",
    });
    assert.equal(result.status, 1, mode);
    assert.match(result.stderr, /missing trusted review context/);
  }
});

test("A2: each attempt is empty/external and only regular successful exact output is usable", (t) => {
  const parent = owned(t),
    workspace = join(parent, "workspace");
  mkdirSync(workspace);
  const first = newAttempt(parent, workspace),
    retry = newAttempt(parent, workspace);
  assert.notEqual(first, retry);
  assert.throws(() => readAttempt(first, workspace, "success"));
  writeFileSync(join(workspace, "verdict.txt"), "PASS");
  assert.throws(() => readAttempt(first, workspace, "success"));
  writeFileSync(join(first, "review-summary.md"), "summary <!-- mw-review-state {forged} -->");
  for (const invalid of ["PASS extra", "PASS\nextra", " PASS", "PASS\r\n", "PASS\n\n", ""]) {
    writeFileSync(join(first, "verdict.txt"), invalid);
    assert.throws(() => readAttempt(first, workspace, "success"));
  }
  writeFileSync(join(first, "verdict.txt"), "PASS\n");
  assert.throws(() => readAttempt(first, workspace, "failure"));
  assert.deepEqual(readAttempt(first, workspace, "success"), {
    verdict: "PASS",
    summary: "summary",
  });
  rmSync(join(first, "verdict.txt"));
  symlinkSync(join(workspace, "verdict.txt"), join(first, "verdict.txt"));
  assert.throws(() => readAttempt(first, workspace, "success"));
  assert.throws(() => readAttempt(workspace, workspace, "success"));
  assert.throws(() => newAttempt(workspace, workspace));
});

test("A2: CLI selects successful first or retry only, and failed retry PASS never admits", (t) => {
  const parent = owned(t),
    first = newAttempt(parent, process.cwd()),
    retry = newAttempt(parent, process.cwd());
  for (const [dir, verdict] of [
    [first, "PASS"],
    [retry, "CHANGES_REQUESTED"],
  ]) {
    writeFileSync(join(dir, "verdict.txt"), verdict);
    writeFileSync(join(dir, "review-summary.md"), verdict);
  }
  for (const [a, b, expected] of [
    ["success", "skipped", 1],
    ["failure", "success", 2],
    ["failure", "failure", null],
  ]) {
    const state = join(parent, `state-${a}-${b}.json`);
    writeFileSync(state, JSON.stringify({ receipt: receipt() }));
    const r = spawnSync(process.execPath, [SCRIPT, "select"], {
      env: {
        ...process.env,
        GITHUB_OUTPUT: "",
        REPO: repo.name,
        PR: "7",
        HAS_CLAUDE_AUTH: "true",
        REVIEW_STATE: state,
        FIRST_DIR: first,
        RETRY_DIR: retry,
        REVIEW_OUTCOME: a,
        RETRY_OUTCOME: b,
        FIRST_EXEC: "first-sdk",
        RETRY_EXEC: "retry-sdk",
      },
      encoding: "utf8",
    });
    assert.equal(r.status, expected ? 0 : 1, r.stderr);
    if (expected) {
      const result = JSON.parse(readFileSync(state));
      assert.equal(result.receipt.selected, expected);
      assert.match(r.stdout, new RegExp(expected === 1 ? "first-sdk" : "retry-sdk"));
    } else {
      // Only an annotation carries the reason into the run's summary (ADR-0004).
      assert.match(r.stderr, /^::error::No usable review verdict[^\n]*last SDK result: /m);
    }
  }
});

test("A3: closed receipt schema rejects extra fields and contradictory modes", () => {
  assert.deepEqual(parseReceipt(Buffer.from(JSON.stringify(receipt()))), receipt());
  for (const change of [
    (r) => {
      r.extra = true;
    },
    (r) => {
      r.version = 1;
    },
    (r) => {
      r.identity.head.sha = "wrong";
    },
    (r) => {
      r.identity.extra = true;
    },
    (r) => {
      r.native.attempt = 0;
    },
    (r) => {
      r.native.path = "other.yml";
    },
    (r) => {
      r.verdict = "APPROVED";
    },
    (r) => {
      r.mode = "carry";
    },
    (r) => {
      r.outcome = "failure";
    },
    (r) => {
      r.root = {};
    },
  ]) {
    const r = receipt();
    change(r);
    assert.throws(() => parseReceipt(Buffer.from(JSON.stringify(r))));
  }
  assert.equal(
    stripMarkers("summary<!-- mw-review-state\n{bad} -->tail<!-- mw-review-state unfinished"),
    "summarytail",
  );
});

test("A3/A7: diff capture rereads PR and binds exact bytes; moving head/base aborts", () => {
  const f = fixture();
  assert.deepEqual(capture(f.t, repo, 7), identity);
  const api = f.t.api;
  let reads = 0;
  f.t.api = (path) => {
    const r = api(path);
    if (path.endsWith("pulls/7") && ++reads === 2) r.base.sha = commit(9);
    return r;
  };
  assert.throws(() => capture(f.t, repo, 7), /PR changed/);
});

test("A3: diff capture hands the transport the PR's base and head shas once, never a bare read", () => {
  const f = fixture();
  const original = f.t.diff;
  const args = [];
  f.t.diff = (...received) => {
    args.push(received);
    return original(...received);
  };
  assert.deepEqual(capture(f.t, repo, 7), identity);
  assert.equal(args.length, 1);
  assert.equal(args[0].length, 1, "diff was read without the PR's shas");
  const [bound] = args[0];
  assert.deepEqual(
    { base: { sha: bound.base.sha }, head: { sha: bound.head.sha } },
    { base: { sha: commit(2) }, head: { sha: commit(1) } },
  );
});

test("A3: capture succeeds through the real transport when the PR diff form answers 406", async (t) => {
  const dir = owned(t);
  const f = fixture();
  const { chmodSync } = await import("node:fs");
  const { delimiter } = await import("node:path");
  writeFileSync(join(dir, "fixtures.json"), JSON.stringify(Object.fromEntries(f.data)));
  writeFileSync(join(dir, "diff.patch"), f.t.diff(identity));
  writeFileSync(
    join(dir, "fake-gh.mjs"),
    `import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const dir = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
appendFileSync(join(dir, "calls.log"), JSON.stringify(args) + "\\n");
if (args[0] !== "api") process.exit(1);
process.stdout.write("HTTP/1.1 200 OK\\nContent-Type: application/json\\r\\n\\r\\n");
if (args[2] === "-H" && args[3] === "Accept: application/vnd.github.diff") {
  if (/\\/pulls\\/\\d+$/.test(args[1])) {
    process.stderr.write("gh: Sorry, the diff exceeded the maximum number of files (300). (HTTP 406)\\n");
    process.exit(1);
  }
  if (/\\/compare\\/[0-9a-f]{40}\\.\\.\\.[0-9a-f]{40}$/.test(args[1])) {
    process.stdout.write(readFileSync(join(dir, "diff.patch")));
    process.exit(0);
  }
  process.exit(1);
}
const data = JSON.parse(readFileSync(join(dir, "fixtures.json"), "utf8"));
if (!Object.hasOwn(data, args[1])) process.exit(1);
process.stdout.write(JSON.stringify(data[args[1]]));
`,
  );
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "fake-gh.mjs")}" "$@"\n`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const env = { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN };
  try {
    process.env.PATH = `${dir}${delimiter}${env.PATH}`;
    process.env.GH_TOKEN = "fixture-token";
    const { transport } = await import("./review-receipt.ts");
    assert.deepEqual(capture(transport(repo.name, 7), repo, 7), identity);
  } finally {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const calls = readFileSync(join(dir, "calls.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const diffReads = calls
    .filter((call) => call.includes("Accept: application/vnd.github.diff"))
    .map((call) => call[1]);
  assert.deepEqual(diffReads, [`repos/example/repo/compare/${commit(2)}...${commit(1)}`]);
  assert.equal(
    calls.filter((call) => call[1] === "repos/example/repo/pulls/7").length,
    2,
    "PR reread before and after the diff",
  );
});

test("A4: real ZIP reader rejects corrupt, extra, symlink, oversize and wrong digest", (t) => {
  const dir = owned(t),
    bytes = archive(dir);
  assert.deepEqual(readArchive(bytes, hash(bytes)), receipt());
  assert.throws(() => readArchive(bytes, "b".repeat(64)));
  const extra = archive(dir, receipt(), true);
  assert.throws(() => readArchive(extra, hash(extra)));
  const broken = bytes.subarray(0, bytes.length - 7);
  assert.throws(() => readArchive(broken, hash(broken)));
  const large = Buffer.alloc(ZIP_LIMIT + 1);
  assert.throws(() => readArchive(large, hash(large)));
  const bigJson = archive(dir, { text: "a".repeat(65537) });
  assert.throws(() => readArchive(bigJson, hash(bigJson)));
  rmSync(join(dir, "receipt.json"));
  rmSync(join(dir, "receipt.zip"));
  symlinkSync("extra", join(dir, "receipt.json"));
  execFileSync("zip", ["-qy", "receipt.zip", "receipt.json"], { cwd: dir });
  const link = readFileSync(join(dir, "receipt.zip"));
  assert.throws(() => readArchive(link, hash(link)));
});

test("A4: download follows HTTPS redirect without API credential; incomplete/auth/timeout fail", async (t) => {
  const bytes = archive(owned(t));
  let requests = 0;
  const request = async (_url, options) => {
    requests++;
    if (requests === 1) {
      assert.equal(options.headers.Authorization, "Bearer gate-token");
      assert.equal(options.redirect, "manual");
      return new Response(null, {
        status: 302,
        headers: { location: "https://artifact.example/receipt" },
      });
    }
    assert.equal(options.headers, undefined);
    assert.equal(options.redirect, "error");
    return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
  };
  assert.deepEqual(
    await downloadReceipt(repo.name, 1, hash(bytes), request, "gate-token"),
    receipt(),
  );
  await assert.rejects(
    downloadReceipt(repo.name, 1, hash(bytes), async () => new Response(null, { status: 403 })),
  );
  await assert.rejects(
    downloadReceipt(repo.name, 1, hash(bytes), async () => {
      throw new DOMException("timeout", "TimeoutError");
    }),
  );
  let call = 0;
  await assert.rejects(
    downloadReceipt(repo.name, 1, hash(bytes), async () =>
      ++call === 1
        ? new Response(null, { status: 302, headers: { location: "https://artifact.example/r" } })
        : new Response(bytes, { headers: { "content-length": "1" } }),
    ),
    /incomplete/,
  );
});

test("a request that rejects before any response is retried once on each host; responses and timeouts are not", async (t) => {
  const bytes = archive(owned(t));
  const redirect = () =>
    new Response(null, { status: 302, headers: { location: "https://artifact.example/receipt" } });
  const body = () => new Response(bytes, { headers: { "content-length": String(bytes.length) } });
  const stub = (plan) => {
    const urls = [];
    const request = async (url) => {
      urls.push(String(url));
      const step = plan[urls.length - 1];
      if (step instanceof Error) throw step;
      return step();
    };
    request.storage = () =>
      urls.filter((url) => url.startsWith("https://artifact.example/")).length;
    request.api = () => urls.filter((url) => url.startsWith("https://api.github.com/")).length;
    return request;
  };
  const dropped = () => new TypeError("fetch failed");
  let request = stub([redirect, dropped(), body]);
  assert.deepEqual(await downloadReceipt(repo.name, 1, hash(bytes), request, "t"), receipt());
  assert.equal(request.storage(), 2);
  request = stub([redirect, dropped(), dropped(), body]);
  await assert.rejects(
    downloadReceipt(repo.name, 1, hash(bytes), request, "t"),
    /^GitHubReadError: artifact storage gave no response \(request failed\)$/,
  );
  assert.equal(request.storage(), 2);
  request = stub([redirect, () => new Response(null, { status: 403 }), body]);
  await assert.rejects(downloadReceipt(repo.name, 1, hash(bytes), request, "t"));
  assert.equal(request.storage(), 1);
  request = stub([redirect, new DOMException("timeout", "TimeoutError"), body]);
  // The abort reaches the request as its own rejection: a real timeout leaves
  // the signal aborted, and the stub plants that state before rejecting.
  const aborted = async (url, options) => {
    if (String(url).startsWith("https://artifact.example/")) {
      Object.defineProperty(options.signal, "aborted", { value: true });
      return request(url, options);
    }
    return request(url, options);
  };
  await assert.rejects(
    downloadReceipt(repo.name, 1, hash(bytes), aborted, "t"),
    /^GitHubReadError: artifact storage gave no response \(timed out\)$/,
  );
  assert.equal(request.storage(), 1);
  // The API read gets the same one fresh request, and a 302 from it leads on
  // to the storage read as usual.
  request = stub([dropped(), redirect, body]);
  assert.deepEqual(await downloadReceipt(repo.name, 1, hash(bytes), request, "t"), receipt());
  assert.equal(request.api(), 2);
  assert.equal(request.storage(), 1);
  request = stub([dropped(), dropped(), redirect, body]);
  await assert.rejects(
    downloadReceipt(repo.name, 1, hash(bytes), request, "t"),
    /^GitHubReadError: GitHub gave no response for actions\/artifacts\/1\/zip \(request failed\)$/,
  );
  assert.equal(request.api(), 2);
  assert.equal(request.storage(), 0);
  request = stub([new DOMException("timeout", "TimeoutError"), redirect, body]);
  const apiAborted = async (url, options) => {
    if (String(url).startsWith("https://api.github.com/"))
      Object.defineProperty(options.signal, "aborted", { value: true });
    return request(url, options);
  };
  await assert.rejects(
    downloadReceipt(repo.name, 1, hash(bytes), apiAborted, "t"),
    /^GitHubReadError: GitHub gave no response for actions\/artifacts\/1\/zip \(timed out\)$/,
  );
  assert.equal(request.api(), 1);
  assert.equal(request.storage(), 0);
});

test("A5: native full PASS and repeated carry point directly at original full root", async () => {
  const f = fixture(),
    first = f.add();
  assert.deepEqual(await carry(f.t, now, latestPrior(f.t, now)), first.root);
  const intermediate = receipt(25);
  intermediate.mode = "carry";
  intermediate.selected = 0;
  intermediate.root = first.root;
  const next = f.add(intermediate, "2020-01-01T00:00:01Z");
  assert.deepEqual(await carry(f.t, now, latestPrior(f.t, now)), first.root);
  assert.notDeepEqual(first.root, next.root);
  f.data.get("repos/example/repo/actions/runs/20").run_attempt = 2;
  assert.equal(await carry(f.t, now, latestPrior(f.t, now)), null);
});

test("A5: newer failed/pending/cancelled/non-PASS never searches backward for PASS", async () => {
  for (const [status, conclusion] of [
    ["completed", "failure"],
    ["queued", null],
    ["in_progress", null],
    ["completed", "cancelled"],
    ["completed", "success"],
  ]) {
    const f = fixture();
    f.add();
    const r = receipt(25);
    r.verdict = "CHANGES_REQUESTED";
    const next = f.add(r, "2020-01-01T00:00:01Z");
    next.run.status = status;
    next.run.conclusion = conclusion;
    f.data.set("repos/example/repo/actions/runs/25/attempts/1", structuredClone(next.run));
    assert.equal(await carry(f.t, now, latestPrior(f.t, now)), null);
  }
});

test("A5: changed patch and confirmed absent/expired evidence fall back; contradictory identities abort", async () => {
  for (const mutate of [
    (f) => {
      f.data.get("repos/example/repo/actions/artifacts/200").expired = true;
    },
    (f) => {
      f.data.set("repos/example/repo/actions/runs/20/artifacts?per_page=100&page=1", {
        total_count: 0,
        artifacts: [],
      });
    },
  ]) {
    const f = fixture();
    f.add();
    mutate(f);
    assert.equal(await carry(f.t, now, latestPrior(f.t, now)), null);
  }
  for (const mutate of [
    (f) => {
      f.receipts.get(200).identity.pr = 8;
    },
    (f) => {
      f.receipts.get(200).identity.patch = commit(8);
    },
    (f) => {
      f.receipts.get(200).identity.head.sha = commit(8);
    },
    (f) => {
      f.receipts.get(200).identity.base.sha = commit(8);
    },
    (f) => {
      f.receipts.get(200).identity.repo.id = 11;
    },
    (f) => {
      f.receipts.get(200).native.run = 21;
    },
    (f) => {
      f.receipts.get(200).native.attempt = 2;
    },
    (f) => {
      f.receipts.get(200).native.workflow = 91;
    },
    (f) => {
      f.data.get("repos/example/repo/actions/artifacts/200").workflow_run.head_sha = commit(8);
    },
    (f) => {
      f.data.get("repos/example/repo/actions/artifacts/200").digest = "bad";
    },
    (f) => {
      f.data.get(
        "repos/example/repo/actions/runs/20/attempts/1/jobs?per_page=100&page=1",
      ).jobs[0].steps[1].conclusion = "failure";
    },
    (f) => {
      f.data.get(
        "repos/example/repo/actions/runs/20/attempts/1/jobs?per_page=100&page=1",
      ).jobs[0].steps[0].conclusion = "failure";
    },
  ]) {
    const f = fixture();
    f.add();
    mutate(f);
    await assert.rejects(carry(f.t, now, latestPrior(f.t, now)));
  }
});

test("A5: a receipt taken under other head/base refs is stale: no carry, no abort", async () => {
  for (const mutate of [
    (f) => {
      f.receipts.get(200).identity.base.ref = "feature/previous-base";
    },
    (f) => {
      f.receipts.get(200).identity.head.ref = "feature/renamed-head";
    },
  ]) {
    const f = fixture();
    f.add();
    mutate(f);
    assert.equal(await carry(f.t, now, latestPrior(f.t, now)), null);
    assert(!f.calls.some((c) => c.startsWith("repos/example/repo/compare/")));
  }
});
test("A6: later pages are read for runs/jobs/artifacts; truncated/duplicate reads fail", async () => {
  for (const kind of ["workflow_runs", "jobs", "artifacts"]) {
    const f = fixture();
    f.add();
    const path =
      kind === "workflow_runs"
        ? f.workflow
        : kind === "jobs"
          ? "repos/example/repo/actions/runs/20/attempts/1/jobs?per_page=100&page=1"
          : "repos/example/repo/actions/runs/20/artifacts?per_page=100&page=1";
    const value = f.data.get(path),
      original = value[kind];
    f.data.set(path, { total_count: original.length + 1, [kind]: original });
    f.data.set(path.replace("&page=1", "&page=2"), {
      total_count: original.length + 1,
      [kind]: [],
    });
    await assert.rejects(async () => carry(f.t, now, latestPrior(f.t, now)), /fetched/);
    f.data.set(path.replace("&page=1", "&page=2"), {
      total_count: original.length + 1,
      [kind]: [original[0]],
    });
    await assert.rejects(async () => carry(f.t, now, latestPrior(f.t, now)), /duplicate/);
  }
  const f = fixture();
  f.add();
  f.data.get("repos/example/repo/actions/runs/20").display_title = "";
  assert.throws(() => latestPrior(f.t, now), /invalid review routing/);
  const g = fixture();
  g.add();
  g.add(receipt(25));
  assert.throws(() => latestPrior(g.t, now), { message: "ambiguous attempt order" });
});

// The shape GitHub left for review runs whose pinned reusable workflow could not
// be resolved: a first attempt named after the workflow, failed, with no job
// and no artifact. `change` breaks one part of that shape.
const LATER = "2020-01-01T00:00:05Z";
function startupFailure(f, id, change = () => {}) {
  const run = {
    id,
    run_attempt: 1,
    workflow_id: 90,
    path: ".github/workflows/claude-review.yml",
    event: "workflow_run",
    display_title: "Claude Review",
    repository: f.data.get("repos/example/repo"),
    head_repository: f.data.get("repos/example/repo"),
    head_branch: "main",
    head_sha: commit(5),
    pull_requests: [],
    status: "completed",
    conclusion: "failure",
    run_started_at: LATER,
  };
  const jobs = { total_count: 0, jobs: [] };
  const artifacts = { total_count: 0, artifacts: [] };
  const base = `repos/example/repo/actions/runs/${id}`;
  f.data.set(base, run);
  f.data.set(`${base}/attempts/1/jobs?per_page=100&page=1`, jobs);
  f.data.set(`${base}/artifacts?per_page=100&page=1`, artifacts);
  change({ run, jobs, artifacts, base });
  const list = f.data.get(f.workflow);
  list.workflow_runs.push(structuredClone(run));
  list.total_count = list.workflow_runs.length;
}

test("a first attempt that failed at startup, newer than the PASS, is set aside", async () => {
  const f = fixture();
  const pass = f.add();
  startupFailure(f, 40);
  const prior = latestPrior(f.t, now);
  assert.equal(prior.id, 20);
  assert.deepEqual(await carry(f.t, now, prior), pass.root);
  const g = admissionFixture();
  startupFailure(g, 40);
  assert.deepEqual(await admit(g), {
    state: "admitted",
    reason: "native PASS (run 30, attempt 1)",
  });
});

test("an unrouted run with any trace of a step, a later attempt or another end is refused", () => {
  const job = { id: 4000, run_id: 40, run_attempt: 1, status: "completed" };
  const artifact = { id: 400, name: "anything", expired: false };
  for (const [label, change] of [
    ["artifact", (s) => Object.assign(s.artifacts, { total_count: 1, artifacts: [artifact] })],
    ["job", (s) => Object.assign(s.jobs, { total_count: 1, jobs: [job] })],
    ["second attempt", (s) => (s.run.run_attempt = 2)],
    ["success", (s) => (s.run.conclusion = "success")],
    ["cancelled", (s) => (s.run.conclusion = "cancelled")],
  ]) {
    const f = fixture();
    f.add();
    startupFailure(f, 40, change);
    assert.throws(() => latestPrior(f.t, now), /invalid review routing/, label);
  }
  // The single read decides, not the listing: a run rerun, or routed, after it was listed.
  for (const change of [
    (run) => (run.run_attempt = 2),
    (run) => (run.display_title = `Claude Review / PR 7 / ${commit(1)} / DCO 1040:1`),
  ]) {
    const f = fixture();
    f.add();
    startupFailure(f, 40);
    change(f.data.get("repos/example/repo/actions/runs/40"));
    assert.throws(() => latestPrior(f.t, now), /invalid review routing/);
  }
});

test("more than 20 startup-failed runs in one history read are refused by name", () => {
  const f = fixture();
  f.add();
  for (let id = 40; id < 60; id += 1) startupFailure(f, id);
  assert.equal(latestPrior(f.t, now).id, 20);
  startupFailure(f, 60);
  assert.throws(() => latestPrior(f.t, now), {
    message: "startup-failed review run budget exceeded",
  });
});

test("a startup-failed run whose job or artifact listing reads short is refused, not set aside", () => {
  for (const kind of ["jobs", "artifacts"]) {
    const f = fixture();
    f.add();
    startupFailure(f, 40);
    const path =
      kind === "jobs"
        ? "repos/example/repo/actions/runs/40/attempts/1/jobs?per_page=100&page=1"
        : "repos/example/repo/actions/runs/40/artifacts?per_page=100&page=1";
    const row = { id: 4000 };
    f.data.set(path, { total_count: 2, [kind]: [row] });
    f.data.set(path.replace("&page=1", "&page=2"), { total_count: 2, [kind]: [] });
    assert.throws(() => latestPrior(f.t, now), /fetched/, kind);
    f.data.set(path.replace("&page=1", "&page=2"), { total_count: 2, [kind]: [row] });
    assert.throws(() => latestPrior(f.t, now), /duplicate/, kind);
  }
});

const TIE = "2020-01-01T00:00:01Z";
function settle(f, added, status, conclusion) {
  added.run.status = status;
  added.run.conclusion = conclusion;
  f.data.set(
    `repos/example/repo/actions/runs/${added.run.id}/attempts/1`,
    structuredClone(added.run),
  );
}
// The observed tie: a new-head and an old-head DCO completion in one second,
// both reviews cancelled by the PR's concurrency group.
function cancelledTie(f, start = TIE) {
  settle(f, f.add(receipt(25), start), "completed", "cancelled");
  const old = receipt(26);
  old.identity.head.sha = commit(8);
  settle(f, f.add(old, start), "completed", "cancelled");
}

test("a cancelled same-second pair on top is the latest, highest id, and forces a full review", async () => {
  const f = fixture();
  f.add();
  cancelledTie(f);
  const prior = latestPrior(f.t, now);
  assert.equal(prior.id, 26);
  assert.equal(await carry(f.t, now, prior), null);
});

test("a same-second pair below the newest second decides nothing", async () => {
  const f = fixture();
  f.add();
  cancelledTie(f);
  const pass = f.add(receipt(27), "2020-01-01T00:00:02Z");
  const prior = latestPrior(f.t, now);
  assert.equal(prior.id, 27);
  assert.deepEqual(await carry(f.t, now, prior), pass.root);
});

test("a PASS tied with any non-success attempt yields to it and never carries", async () => {
  for (const [status, conclusion] of [
    ["completed", "cancelled"],
    ["completed", "failure"],
    ["in_progress", null],
    ["queued", null],
  ])
    for (const [pass, other] of [
      [27, 25],
      [25, 27],
    ]) {
      const label = `${status}/${conclusion} pass=${pass}`;
      const f = fixture();
      f.add();
      f.add(receipt(pass), TIE);
      settle(f, f.add(receipt(other), TIE), status, conclusion);
      const prior = latestPrior(f.t, now);
      assert.equal(prior.id, other, label);
      assert.equal(await carry(f.t, now, prior), null, label);
    }
});

test("the latest attempt does not depend on the history's read order", async () => {
  const f = fixture();
  f.add();
  cancelledTie(f);
  const prior = latestPrior(f.t, now);
  f.data.get(f.workflow).workflow_runs.reverse();
  assert.equal(latestPrior(f.t, now).id, prior.id);
  await publish(f.t, now, prior, f.current.root);
  assert.equal(f.calls.at(-1), "POST:repos/example/repo/issues/7/labels");
});

test("A7: publication validates upload, rereads PR/history, and only then mutates", async () => {
  const f = fixture();
  const prior = f.add();
  const r = structuredClone(now);
  r.mode = "carry";
  r.selected = 0;
  r.root = prior.root;
  f.receipts.set(300, r);
  const selected = latestPrior(f.t, r);
  await publish(f.t, r, selected, f.current.root);
  // The label is the last write. The approval on the judged head is a status
  // that the run only hands on, for the review approval App to write.
  assert.equal(f.calls.at(-1), "POST:repos/example/repo/issues/7/labels");
  assert.deepEqual(f.statuses, []);
  assert.deepEqual(f.recorded, [
    {
      sha: r.identity.head.sha,
      state: "success",
      context: "claude-approved",
      description: `Claude review PASS (run ${r.native.run})`,
      target_url: `https://github.com/example/repo/actions/runs/${r.native.run}`,
    },
  ]);
  assert(f.calls.indexOf("download:300") < f.calls.lastIndexOf("repos/example/repo/pulls/7"));
  const historyRead = f.calls.findLastIndex((path) => path.includes("/workflows/90/runs?"));
  assert(historyRead >= 0 && historyRead < f.calls.length - 1);
  for (const mutate of [
    (g) => {
      g.pr.head.sha = commit(9);
    },
    (g) => {
      g.current.run.run_attempt = 2;
    },
    (g) => {
      g.current.artifact.digest = `sha256:${"b".repeat(64)}`;
    },
    (g) => {
      g.add(receipt(25), "2020-01-01T00:00:01Z");
    },
    (g) => {
      g.t.mutate = () => {
        throw new Error("label failed");
      };
    },
  ]) {
    const g = fixture();
    const before = latestPrior(g.t, now);
    mutate(g);
    await assert.rejects(publish(g.t, now, before, g.current.root));
  }
  // The publish writes no status: with every status write refused, it still
  // sets the label and then hands the status on.
  const g = fixture();
  const before = latestPrior(g.t, now);
  const write = g.t.mutate;
  g.t.mutate = (method, path, fields) => {
    if (path.includes("/statuses/")) throw new Error("a status was POSTed");
    write(method, path, fields);
  };
  const record = g.t.recordStatus;
  g.t.recordStatus = (sha, fields) => {
    assert.deepEqual(g.pr.labels, [{ name: "claude-approved" }], "the label comes first");
    record(sha, fields);
  };
  await publish(g.t, now, before, g.current.root);
  assert.deepEqual(g.pr.labels, [{ name: "claude-approved" }]);
  assert.deepEqual(
    g.recorded.map(({ sha, state, context }) => ({ sha, state, context })),
    [{ sha: now.identity.head.sha, state: "success", context: "claude-approved" }],
  );
});

// A verdict already produced is published again from its first read
// when GitHub was transiently unavailable. The 503 has the shape GitHub once
// answered (a text body, a short Retry-After, quota remaining).
const OBSERVED = Date.UTC(2030, 0, 1);
const answered =
  (status, retryAfter = "2") =>
  (path) =>
    new GitHubReadError(
      responseFailure(
        status,
        ["Retry-After", retryAfter, "X-Ratelimit-Remaining", "4173"],
        Buffer.from("Service Unavailable\n"),
        "github.com",
        OBSERVED,
        false,
        path.split("?")[0],
      ),
    );
// The first `failures` reads of `target` throw; the fixture answers the rest.
function publishing(target, failures, error) {
  const f = fixture();
  const api = f.t.api;
  const seen = { hits: 0, waits: [], lines: [] };
  // The prior history is read before the publish begins, as `decide` does.
  const prior = latestPrior(f.t, now);
  f.calls.length = 0;
  f.t.api = (path) => {
    const hit = typeof target === "function" ? target(path) : path === target;
    if (hit && ++seen.hits <= failures) throw error(path);
    return api(path);
  };
  const run = () =>
    publishWithRetry(f.t, now, prior, f.current.root, {
      wait: async (ms) => void seen.waits.push(ms),
      report: (line) => seen.lines.push(line),
      now: () => OBSERVED,
    });
  const posts = () =>
    f.calls.filter((call) => call === "POST:repos/example/repo/issues/7/labels").length;
  return { f, seen, run, posts, prior };
}
const PULL = "repos/example/repo/pulls/7";

test("a publish whose pull request read met one 503 starts over and labels once", async () => {
  const p = publishing(PULL, 1, answered(503));
  await p.run();
  assert.equal(p.posts(), 1);
  assert.deepEqual(p.seen.waits, [10_000]);
  assert.deepEqual(p.seen.lines, [
    `review-reuse: publish attempt 1 of 3 failed: GitHub answered 503 for ${PULL}; reading again in 10s`,
  ]);
  // It started over from the FIRST read, not from the one that failed.
  const artifact = p.f.calls.filter((call) => /\/actions\/artifacts\/\d+$/.test(call)).length;
  assert.equal(artifact, 2, p.f.calls.join("\n"));
});

test("three 503s in a row end the publish with the last failure and no label", async () => {
  const p = publishing(PULL, Infinity, answered(503));
  await assert.rejects(p.run(), new RegExp(`^GitHubReadError: GitHub answered 503 for ${PULL}$`));
  assert.equal(p.posts(), 0);
  assert.equal(p.seen.hits, 3);
  assert.deepEqual(p.seen.waits, [10_000, 30_000]);
  assert.equal(p.seen.lines.length, 2);
  // The second wait is long enough that a later attempt can pass.
  const recovered = publishing(PULL, 2, answered(503));
  await recovered.run();
  assert.equal(recovered.posts(), 1);
  assert.deepEqual(recovered.seen.waits, [10_000, 30_000]);
});

test("Retry-After stretches the wait up to a minute and ends the publish past it", async () => {
  const within = publishing(PULL, 1, answered(503, "45"));
  await within.run();
  assert.deepEqual(within.seen.waits, [45_000]);
  assert.match(within.seen.lines[0], /reading again in 45s$/);
  const edge = publishing(PULL, 1, answered(503, "60"));
  await edge.run();
  assert.deepEqual(edge.seen.waits, [60_000]);
  for (const seconds of ["61", "120"]) {
    const past = publishing(PULL, Infinity, answered(503, seconds));
    await assert.rejects(past.run(), /GitHub answered 503/);
    assert.deepEqual([past.seen.hits, past.seen.waits, past.posts()], [1, [], 0]);
  }
});

test("a failed history page inside the publish is the same transient read", async () => {
  const p = publishing((path) => path.includes("/workflows/90/runs?"), 1, answered(502));
  await p.run();
  assert.equal(p.seen.hits > 1, true);
  assert.equal(p.posts(), 1);
  assert.deepEqual(p.seen.waits, [10_000]);
  assert.match(
    p.seen.lines[0],
    /attempt 1 of 3 failed: GitHub answered 502 for repos\/example\/repo\/actions\/workflows\/90\/runs; /,
  );
});

test("the publish CLI's guard is the first read of every attempt, so its 503 restarts too", async () => {
  const p = publishing(PULL, 1, answered(503));
  p.f.pr.user = { type: "User" };
  p.f.data.set("repos/example/repo/collaborators/maintainer/permission", { permission: "write" });
  const ref = route(p.f.current.run.display_title);
  const context = {
    identity: now.identity,
    upstream: ref,
    actor: upstream(p.f.t.api, repo, ref).run.actor,
  };
  p.seen.hits = 0;
  p.f.calls.length = 0;
  const options = {
    wait: async (ms) => void p.seen.waits.push(ms),
    report: (line) => p.seen.lines.push(line),
    now: () => OBSERVED,
  };
  await publishGuarded(p.f.t, context, now, p.prior, p.f.current.root, options);
  assert.equal(p.posts(), 1);
  assert.deepEqual(p.seen.waits, [10_000]);
  assert.match(
    p.seen.lines[0],
    new RegExp(`attempt 1 of 3 failed: GitHub answered 503 for ${PULL}; `),
  );
  // The read that failed was the guard's: the publisher's own first read (the
  // uploaded artifact) happened once, on the attempt the guard let through.
  assert.equal(p.f.calls.filter((call) => /\/actions\/artifacts\/\d+$/.test(call)).length, 1);
  // A guard that refuses (the subject moved) is not a transient failure.
  const moved = publishing(PULL, 0, answered(503));
  moved.f.pr.user = p.f.pr.user;
  moved.f.data.set("repos/example/repo/collaborators/maintainer/permission", {
    permission: "write",
  });
  await assert.rejects(
    publishGuarded(
      moved.f.t,
      { ...context, identity: { ...now.identity, patch: commit(9) } },
      now,
      moved.prior,
      moved.f.current.root,
      options,
    ),
    /review subject moved/,
  );
  assert.deepEqual(moved.seen.waits, []);
  assert.equal(moved.posts(), 0);
});

test("nothing but a transient failure is published again — a mismatch, a 4xx and quota fail at once", async () => {
  for (const status of [404, 401, 403, 429]) {
    const p = publishing(PULL, Infinity, answered(status));
    await assert.rejects(p.run());
    assert.deepEqual([p.seen.hits, p.seen.waits, p.posts()], [1, [], 0], String(status));
  }
  const mismatch = publishing(PULL, 0, answered(503));
  let downloads = 0;
  mismatch.f.t.download = async () => {
    downloads++;
    return { ...now, verdict: "CHANGES_REQUESTED" };
  };
  await assert.rejects(mismatch.run(), /uploaded receipt differs/);
  assert.deepEqual([downloads, mismatch.seen.waits, mismatch.posts()], [1, [], 0]);
  // A label write that fails is named and not repeated.
  const write = publishing(PULL, 0, answered(503));
  let writes = 0;
  write.f.t.mutate = () => {
    writes++;
    throw new Error("label failed");
  };
  await assert.rejects(write.run(), /label failed/);
  assert.deepEqual([writes, write.seen.waits], [1, []]);
});

test("A7: PR permission reads clear approval without issue-object access or unrelated label changes", () => {
  const f = fixture();
  assert.throws(() => f.t.api("repos/example/repo/issues/7"), /403.*issues:read/);
  f.calls.length = 0;
  f.pr.labels = [{ name: "do-not-merge" }, { name: "claude-approved" }];
  clearApproval(f.t, identity, 30);
  assert.deepEqual(f.pr.labels, [{ name: "do-not-merge" }]);
  assert.deepEqual(f.calls, [
    "repos/example/repo/pulls/7",
    "DELETE:repos/example/repo/issues/7/labels/claude-approved",
    "repos/example/repo/pulls/7",
  ]);
  f.calls.length = 0;
  clearApproval(f.t, identity, 30);
  assert.deepEqual(f.calls, ["repos/example/repo/pulls/7", "repos/example/repo/pulls/7"]);
  // Each clear hands on a red status for the judged head, whether a label was
  // there or not, and POSTs none.
  assert.deepEqual(f.statuses, []);
  assert.deepEqual(
    f.recorded.map(({ sha, state, context }) => ({ sha, state, context })),
    Array(2).fill({ sha: identity.head.sha, state: "failure", context: "claude-approved" }),
  );
});

test("the CLI's guarded writes read the guard first and keep each write's fields", () => {
  const f = fixture();
  let guards = 0;
  guardWrites(f.t, { identity }, () => guards++);
  // No label to remove: the status handed on is the one write, and it reads the guard.
  clearApproval(f.t, identity, 30);
  assert.equal(guards, 1);
  // A label to remove: the removal and the status are two writes, each with its
  // own guard read directly before it, and the removal keeps its path.
  const labelled = fixture();
  labelled.pr.labels = [{ name: "claude-approved" }];
  const record = labelled.t.recordStatus;
  labelled.t.recordStatus = (sha, fields) => {
    labelled.calls.push("status");
    record(sha, fields);
  };
  guardWrites(labelled.t, { identity }, () => labelled.calls.push("guard"));
  clearApproval(labelled.t, identity, 30);
  const removal = "DELETE:repos/example/repo/issues/7/labels/claude-approved";
  assert.deepEqual(
    labelled.calls.filter((call) => ["guard", "status", removal].includes(call)),
    ["guard", removal, "guard", "status"],
  );
  assert.deepEqual(labelled.pr.labels, []);
  // A transport with no recorder yet would hand the status on unguarded.
  const bare = fixture();
  delete bare.t.recordStatus;
  assert.throws(() => guardWrites(bare.t, { identity }, () => {}), /status recorder/);
  assert.deepEqual(
    f.recorded.map(({ state, context }) => ({ state, context })),
    [{ state: "failure", context: "claude-approved" }],
  );
});

test("each status decided through a transport given an output file becomes the step's output, the last one winning, and none without one", async (t) => {
  const dir = owned(t);
  const output = join(dir, "output");
  const g = fixture();
  recordStatuses(g.t, output);
  const prior = g.add();
  const r = structuredClone(now);
  r.mode = "carry";
  r.selected = 0;
  r.root = prior.root;
  g.receipts.set(300, r);
  // The run's two writes: the clear at its start, the verdict at its end.
  clearApproval(g.t, identity, 30);
  await publish(g.t, r, latestPrior(g.t, r), g.current.root);
  const values = readFileSync(output, "utf8")
    .split("\n")
    .filter((line) => line.startsWith(`${STATUS_OUTPUT}=`))
    .map((line) => JSON.parse(line.slice(STATUS_OUTPUT.length + 1)));
  // GitHub keeps a key's last line: the verdict, with the four fields the App POSTs.
  assert.deepEqual(
    values.map(({ state }) => state),
    ["failure", "success"],
  );
  assert.deepEqual(values.at(-1), {
    sha: r.identity.head.sha,
    state: "success",
    context: "claude-approved",
    description: `Claude review PASS (run ${r.native.run})`,
    target_url: `https://github.com/example/repo/actions/runs/${r.native.run}`,
  });
  assert.deepEqual(g.statuses, []);
  const silent = fixture();
  recordStatuses(silent.t, undefined);
  clearApproval(silent.t, identity, 30);
  assert.deepEqual(silent.statuses, []);
  assert.deepEqual(readdirSync(dir), ["output"]);
});

test("A7: missing/failed removal, authority reads and unexplained404 never grant approval", async () => {
  const f = fixture();
  f.pr.labels = [{ name: "claude-approved" }];
  clearApproval(f.t, identity, 30);
  assert(f.calls.some((c) => c.startsWith("DELETE:")));
  f.pr.labels = [{ name: "claude-approved" }];
  f.t.mutate = () => {};
  assert.throws(() => clearApproval(f.t, identity, 30), /not removed/);
  f.t.api = () => {
    throw new Error("404 unexplained");
  };
  assert.throws(() => latestPrior(f.t, now));
  assert.throws(() => clearApproval(f.t, identity, 30));
  await assert.rejects(publish(f.t, now, null, f.current.root));
});

test("A5: unchanged rebased head carries even when historical PR association follows new head", async () => {
  const f = fixture();
  const old = receipt();
  old.identity.head.sha = commit(8);
  const prior = f.add(old);
  prior.run.pull_requests[0].head.sha = now.identity.head.sha;
  f.data.set(`repos/example/repo/compare/${commit(2)}...${commit(8)}`, {
    merge_base_commit: { sha: commit(3) },
  });
  assert.deepEqual(await carry(f.t, now, latestPrior(f.t, now)), prior.root);
  const changed = structuredClone(now);
  changed.identity.patch = commit(9);
  assert.equal(await carry(f.t, changed, latestPrior(f.t, changed)), null);
});

test("A5: current rerun inspects preceding attempt but cannot reuse superseded full root", async () => {
  const f = fixture();
  f.current.run.run_attempt = 2;
  const current = structuredClone(now);
  current.native.attempt = 2;
  assert.equal(latestPrior(f.t, current).run_attempt, 1);
  assert.equal(await carry(f.t, current, latestPrior(f.t, current)), null);
});

test("A6: successful evidence on later pages is retained across all envelopes", async () => {
  for (const kind of ["workflow_runs", "jobs", "artifacts"]) {
    const f = fixture();
    const prior = f.add();
    const path =
      kind === "workflow_runs"
        ? f.workflow
        : kind === "jobs"
          ? "repos/example/repo/actions/runs/20/attempts/1/jobs?per_page=100&page=1"
          : "repos/example/repo/actions/runs/20/artifacts?per_page=100&page=1";
    const original = f.data.get(path)[kind];
    const unrelated =
      kind === "workflow_runs"
        ? f.current.run
        : kind === "jobs"
          ? { id: 999, steps: [] }
          : { id: 999, name: "other" };
    f.data.set(path, {
      total_count: original.length + (kind === "workflow_runs" ? 0 : 1),
      [kind]: [unrelated],
    });
    f.data.set(path.replace("&page=1", "&page=2"), {
      total_count: original.length + (kind === "workflow_runs" ? 0 : 1),
      [kind]: kind === "workflow_runs" ? [prior.run] : original,
    });
    assert.deepEqual(await carry(f.t, now, latestPrior(f.t, now)), prior.root);
  }
});

test("A7: a CHANGES_REQUESTED receipt never adds approval", async () => {
  const f = fixture();
  const r = structuredClone(now);
  r.verdict = "CHANGES_REQUESTED";
  f.receipts.set(300, r);
  await publish(f.t, r, null, f.current.root);
  assert(!f.calls.includes("POST:repos/example/repo/issues/7/labels"));
  assert.deepEqual(f.statuses, []);
  assert.deepEqual(f.recorded, [
    {
      sha: r.identity.head.sha,
      state: "failure",
      context: "claude-approved",
      description: `No Claude review PASS on this head (run ${r.native.run})`,
      target_url: `https://github.com/example/repo/actions/runs/${r.native.run}`,
    },
  ]);
});

// Duplicate entries produced by the pinned upload action archive component.
test("A4: duplicate and traversal ZIP entries are refused without extraction", (t) => {
  const duplicate = Buffer.from(
    "UEsDBBQACAAIADKcSF0AAAAAAAAAAAAAAAAMAAAAcmVjZWlwdC5qc29upZJNbsMgEIXv8tY0idM/lV17gko5QEVgHKPy48JgJ4p89wqqdu2o3wahYd4bDe+KiVK2MUB2AnQmXbjdMBbnPhJ9FcoMAR8NQaIvzkHAGgps+QJ5RaIx1tMayG4nEJSvL+ms/Oho28qLwJggnwUGUuaGrjwoSHQrgUCiHhJch14EjirTzW77lfy5eWVDbfeUTvTWLHG/EggY21cV9U8gMCrWAyQeVlKHDort1JY0x/TZuzhDvuyaVpXanCwP5bj9LeatdqoYuks0WZo3F+/aHib7kyI8rgQCOgZO0UHiaSXVqgTI/U5AMZMfGbJbRE2xsZoh8f56OEAgkyPNZFquY2Ed24/nojXlXHViZMhQnFu+AVBLBwiIb44iEgEAAAUDAABQSwMEFAAIAAgAMpxIXQAAAAAAAAAAAAAAAAwAAAByZWNlaXB0Lmpzb26lkk1uwyAQhe/y1jSJ0z+VXXuCSjlARWAco/LjwmAninz3Cqp27ajfBqFh3hsN74qJUrYxQHYCdCZduN0wFuc+En0VygwBHw1Boi/OQcAaCmz5AnlFojHW0xrIbicQlK8v6az86GjbyovAmCCfBQZS5oauPChIdCuBQKIeElyHXgSOKtPNbvuV/Ll5ZUNt95RO9NYscb8SCBjbVxX1TyAwKtYDJB5WUocOiu3UljTH9Nm7OEO+7JpWldqcLA/luP0t5q12qhi6SzRZmjcX79oeJvuTIjyuBAI6Bk7RQeJpJdWqBMj9TkAxkx8ZsltETbGxmiHx/no4QCCTI81kWq5jYR3bj+eiNeVcdWJkyFCcW74BUEsHCIhvjiISAQAABQMAAFBLAQItAxQACAAIADKcSF2Ib44iEgEAAAUDAAAMAAAAAAAAAAAAIACAgQAAAAByZWNlaXB0Lmpzb25QSwECLQMUAAgACAAynEhdiG+OIhIBAAAFAwAADAAAAAAAAAAAACAAgIFMAQAAcmVjZWlwdC5qc29uUEsFBgAAAAACAAIAdAAAAJgCAAAAAA==",
    "base64",
  );
  assert.throws(() => readArchive(duplicate, hash(duplicate)), /unexpected ZIP entries/);
  const parent = owned(t);
  const child = join(parent, "child");
  mkdirSync(child);
  writeFileSync(join(parent, "receipt.json"), "{}");
  execFileSync("zip", ["-q", "traversal.zip", "../receipt.json"], { cwd: child });
  const traversal = readFileSync(join(child, "traversal.zip"));
  assert.throws(() => readArchive(traversal, hash(traversal)), /unexpected ZIP entries/);
});

// A stand-in `unzip` that cannot be stopped by SIGTERM: one process, no grandchild holding
// the pipes. The reader runs in a child Node whose PATH finds it first; this process's PATH
// stays as it is. A watchdog ends the child when the reader never returns.
const RECEIPT_MODULE = new URL("./review-receipt.ts", import.meta.url).href;
const WATCHDOG_MS = 20_000;
function stalledUnzip(t, mode) {
  const dir = mkdtempSync(join(tmpdir(), "review-test-"));
  const bin = join(dir, "bin");
  const pids = join(dir, "pids");
  const tmp = join(dir, "tmp");
  for (const made of [bin, pids, tmp]) mkdirSync(made);
  writeFileSync(
    join(bin, "unzip"),
    `#!${process.execPath}
const { writeFileSync, writeSync } = require("node:fs");
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(pids)} + "/" + process.pid, "");
if (${JSON.stringify(mode)} === "flood") {
  const block = Buffer.alloc(4096, 97);
  for (let written = 0; written < 4 * ${JSON_LIMIT}; ) {
    try {
      written += writeSync(1, block);
    } catch (error) {
      if (error.code !== "EAGAIN") break;
    }
  }
}
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );
  const alive = () =>
    readdirSync(pids).filter((pid) => {
      try {
        process.kill(Number(pid), 0);
        return true;
      } catch {
        return false;
      }
    });
  t.after(() => {
    for (const pid of alive()) process.kill(Number(pid), "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });
  archive(dir);
  writeFileSync(
    join(dir, "read.mjs"),
    `import { readFileSync } from "node:fs";
import { hash, readArchive } from ${JSON.stringify(RECEIPT_MODULE)};
const bytes = readFileSync(${JSON.stringify(join(dir, "receipt.zip"))});
const started = Date.now();
let message = null;
try {
  readArchive(bytes, hash(bytes));
} catch (error) {
  message = error.message;
}
process.stdout.write(JSON.stringify({ message, elapsed: Date.now() - started }));
`,
  );
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [join(dir, "read.mjs")],
      {
        env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, TMPDIR: tmp },
        timeout: WATCHDOG_MS,
        killSignal: "SIGKILL",
      },
      (error, stdout) => {
        if (error) return reject(new Error("the reader did not return", { cause: error }));
        resolve({
          ...JSON.parse(stdout),
          started: readdirSync(pids).length,
          alive: alive(),
          left: readdirSync(tmp),
        });
      },
    );
  });
}

test("A4: a child that ignores SIGTERM past the output bound is refused, not waited on", async (t) => {
  const result = await stalledUnzip(t, "flood");
  assert.equal(result.message, "invalid/unsupported ZIP");
  assert.equal(result.elapsed < 10_000, true, `returned after ${result.elapsed}ms`);
  assert.equal(result.started, 1);
  assert.deepEqual(result.alive, []);
  assert.deepEqual(result.left, []);
});

test("A4: a silent child that ignores SIGTERM is refused at the time bound, not waited on", async (t) => {
  const result = await stalledUnzip(t, "silent");
  assert.equal(result.message, "invalid/unsupported ZIP");
  assert.equal(result.elapsed >= 10_000, true, `returned after ${result.elapsed}ms`);
  assert.equal(result.started, 1);
  assert.deepEqual(result.alive, []);
  assert.deepEqual(result.left, []);
});

function admissionFixture() {
  const f = fixture();
  f.current.run.status = "completed";
  f.current.run.conclusion = "success";
  f.data.set("repos/example/repo/actions/workflows/claude-review.yml", {
    id: 90,
    path: ".github/workflows/claude-review.yml",
    state: "active",
  });
  return f;
}
// Moves one side of the pull request and answers the compare of the moved pair
// as GitHub does, so that the admission reaches its own comparison.
function move(f, side) {
  f.pr[side].sha = commit(8);
  f.data.set(`repos/example/repo/compare/${f.pr.base.sha}...${f.pr.head.sha}`, {
    merge_base_commit: { sha: identity.mergeBase },
  });
}
const admit = async (f) =>
  (await import("./review-receipt.ts")).admitReview(repo.name, 7, commit(1), f.t);
test("consumer A1/A8: current native full PASS admits through read-only independent workflow lookup", async () => {
  const f = admissionFixture();
  assert.equal((await admit(f)).state, "admitted");
  assert(f.calls.includes("repos/example/repo/actions/workflows/claude-review.yml"));
  assert(!f.calls.some((c) => c.startsWith("POST:") || c.startsWith("DELETE:")));
});
// ---- A DCO run that was started again --------------------------------------
// Review 20 passed on attempt 1 of DCO run 1020. Starting that run again makes
// attempt 2, and the review that it starts names 1020:2.
const DCO = 1020;
const titled = (attempt, head = commit(1)) =>
  `Claude Review / PR 7 / ${head} / DCO ${DCO}:${attempt}`;
// An earlier review of attempt `attempt` of that DCO run, ended as given.
function reviewOf(f, id, attempt, start, status = "completed", conclusion = "cancelled") {
  const r = receipt(id);
  r.native.upstream = { run: DCO, attempt };
  const added = f.add(r, start);
  added.run.display_title = titled(attempt);
  settle(f, added, status, conclusion);
  return added;
}
const jobsOf = (id) => `repos/example/repo/actions/runs/${id}/attempts/1/jobs?per_page=100&page=1`;
const artifactsOf = (id) => `repos/example/repo/actions/runs/${id}/artifacts?per_page=100&page=1`;
// The same run, ended before its upload step ran: it published no verdict.
function unfinished(f, id, attempt, start, status, conclusion) {
  const added = reviewOf(f, id, attempt, start, status, conclusion);
  f.data.set(artifactsOf(id), { total_count: 0, artifacts: [] });
  const [job] = f.data.get(jobsOf(id)).jobs;
  job.conclusion = added.run.conclusion;
  for (const step of job.steps) if (step.name === UPLOAD_STEP) step.conclusion = "skipped";
  return added;
}
// The same run, whose upload step ran and whose artifact is no longer listed.
function unlisted(f, id, attempt, start, status, conclusion) {
  const added = reviewOf(f, id, attempt, start, status, conclusion);
  f.data.set(artifactsOf(id), { total_count: 0, artifacts: [] });
  return added;
}
// The same run with its jobs' listing changed: a shape that proves no upload
// step skipped.
const doubtful = (change) => (f, id, attempt, start, status, conclusion) => {
  const added = unfinished(f, id, attempt, start, status, conclusion);
  const listing = f.data.get(jobsOf(id));
  change(listing.jobs);
  listing.total_count = listing.jobs.length;
  return added;
};
const uploadStep = (job) => job.steps.find((step) => step.name === UPLOAD_STEP);
const DOUBTFUL = [
  ["a job without a list of steps", (jobs) => delete jobs[0].steps],
  [
    "an upload step that has not ended",
    (jobs) => Object.assign(uploadStep(jobs[0]), { status: "in_progress", conclusion: null }),
  ],
  [
    "another step that has not ended",
    (jobs) => jobs[0].steps.push({ name: "Later", status: "queued", conclusion: null }),
  ],
  [
    "another step without a conclusion",
    (jobs) => jobs[0].steps.push({ name: "Later", status: "completed", conclusion: null }),
  ],
  [
    "another step that is still listed as running",
    (jobs) => jobs[0].steps.push({ name: "Later", status: "in_progress", conclusion: "success" }),
  ],
  ["a job that has not ended", (jobs) => (jobs[0].status = "in_progress")],
  [
    "a successful job whose steps are not listed yet",
    (jobs) => Object.assign(jobs[0], { conclusion: "success", steps: [] }),
  ],
  [
    "a second job whose upload step ran",
    (jobs) => {
      const second = structuredClone(jobs[0]);
      uploadStep(second).conclusion = "success";
      jobs.unshift({ ...second, id: second.id + 1 });
    },
  ],
].map(([label, change]) => [label, doubtful(change), 2, "completed", "failure", "PASS"]);
// The same run, whose upload step was cancelled while it ran.
function interrupted(f, id, attempt, start, status, conclusion) {
  const added = unfinished(f, id, attempt, start, status, conclusion);
  for (const step of f.data.get(jobsOf(id)).jobs[0].steps)
    if (step.name === UPLOAD_STEP) step.conclusion = "cancelled";
  return added;
}
// The same run, started again: its newest attempt uploaded nothing, and
// nothing is listed of an earlier attempt that may have published a verdict.
function startedOver(f, id, attempt, start, status, conclusion) {
  const added = unfinished(f, id, attempt, start, status, conclusion);
  for (const path of [`repos/example/repo/actions/runs/${id}`, f.workflow]) {
    const record = f.data.get(path);
    (record.workflow_runs?.find((run) => run.id === id) ?? record).run_attempt = 2;
  }
  f.data.set(`repos/example/repo/actions/runs/${id}/attempts/2`, {
    ...f.data.get(`repos/example/repo/actions/runs/${id}/attempts/1`),
    run_attempt: 2,
  });
  added.run.run_attempt = 2;
  return added;
}
// The same run, whose upload step is recorded as skipped while an artifact of
// the run is listed.
function listed(f, id, attempt, start, status, conclusion) {
  const added = unfinished(f, id, attempt, start, status, conclusion);
  f.data.set(artifactsOf(id), { total_count: 1, artifacts: [added.artifact] });
  return added;
}
// The running review as the newest attempt of that DCO run started it.
function startedAgain(f, attempt = 2) {
  f.restart(DCO, attempt);
  f.current.run.display_title = titled(attempt);
  const current = structuredClone(now);
  current.native.upstream = { run: DCO, attempt };
  return current;
}
const writes = (f) => f.calls.filter((call) => /^(DELETE|POST):/.test(call));
const REMOVAL = "DELETE:repos/example/repo/issues/7/labels/claude-approved";

test("a PASS whose DCO run was started again is carried, and the carried receipt is admitted", async () => {
  const f = fixture();
  const first = f.add();
  const current = startedAgain(f);
  const prior = latestPrior(f.t, current);
  assert.equal(prior.id, 20);
  assert.deepEqual(await carry(f.t, current, prior), first.root);
  // The run publishes the carry, and a third start carries from the carry.
  current.mode = "carry";
  current.selected = 0;
  current.root = first.root;
  f.receipts.set(300, current);
  await publish(f.t, current, prior, f.current.root);
  assert.deepEqual(writes(f), ["POST:repos/example/repo/issues/7/labels"]);
  assert.deepEqual(
    f.recorded.map(({ state }) => state),
    ["success"],
  );
  // The merge path admits the carried receipt: its own DCO attempt is the
  // newest, and the root's attempt is judged by its own record.
  const g = admissionFixture();
  const root = g.add(receipt(20), "2019-12-31T23:59:00Z").root;
  const carried = startedAgain(g);
  Object.assign(carried, { mode: "carry", selected: 0, root });
  g.receipts.set(300, carried);
  assert.deepEqual(await admit(g), {
    state: "admitted",
    reason: "native PASS (run 30, attempt 1)",
  });
  assert.deepEqual(writes(g), []);
});

test("a review whose own DCO attempt was started again writes nothing, and the merge path does not admit it", async () => {
  const f = fixture();
  f.pr.labels = [{ name: "claude-approved" }];
  f.pr.user = { type: "User" };
  f.data.set("repos/example/repo/collaborators/maintainer/permission", { permission: "write" });
  const ref = route(f.current.run.display_title);
  const context = { identity, upstream: ref, actor: upstream(f.t.api, repo, ref).run.actor };
  guardWrites(f.t, context);
  // The guard lets the writes of the newest attempt through.
  clearApproval(f.t, identity, 30);
  assert.deepEqual(writes(f), [REMOVAL]);
  f.pr.labels = [{ name: "claude-approved" }];
  f.calls.length = 0;
  f.recorded.length = 0;
  f.restart(1030);
  assert.throws(() => clearApproval(f.t, identity, 30), /DCO attempt superseded/);
  // Neither its decision nor its failure may remove the approval.
  await assert.rejects(
    decide(f.t, context, 30, () => structuredClone(now)),
    /DCO attempt superseded/,
  );
  await assert.rejects(
    decide(f.t, context, 30, () => {
      throw new Error("history unreadable");
    }),
    /history unreadable; the approval was not removed: DCO attempt superseded/,
  );
  await assert.rejects(publishGuarded(f.t, context, now, null, f.current.root), /superseded/);
  assert.deepEqual(writes(f), []);
  assert.deepEqual(f.recorded, []);
  assert.deepEqual(f.pr.labels, [{ name: "claude-approved" }]);
  // The newest review of the pull request passed, and its DCO run was started
  // again since: the review of the new attempt answers, not this one.
  const g = admissionFixture();
  assert.equal((await admit(g)).state, "admitted");
  g.restart(1030);
  assert.deepEqual(await admit(g), {
    state: "blocked",
    reason: "run 30, attempt 1: DCO attempt superseded",
  });
});

test("reviews of a superseded DCO attempt that ended without success are set aside, and the earlier PASS is carried", async () => {
  const f = fixture();
  const first = f.add();
  unfinished(f, 25, 2, "2020-01-01T00:00:01Z", "completed", "cancelled");
  unfinished(f, 26, 3, "2020-01-01T00:00:02Z", "completed", "failure");
  const current = startedAgain(f, 4);
  const prior = latestPrior(f.t, current);
  assert.equal(prior.id, 20);
  assert.deepEqual(await carry(f.t, current, prior), first.root);
  // The admission reads the newest review run as it is, set aside or not.
  const g = admissionFixture();
  g.add(receipt(20), "2019-12-31T23:59:00Z");
  unfinished(g, 40, 2, LATER, "completed", "failure");
  g.restart(DCO, 2);
  g.restart(DCO, 3);
  assert.deepEqual(await admit(g), {
    state: "blocked",
    reason: "run 40, attempt 1: DCO attempt superseded",
  });
});

test("only a review that ended without success and without a receipt, on a DCO attempt that is no longer the newest, is set aside", async () => {
  for (const [label, add, attempt, status, conclusion, verdict] of [
    ["success with CHANGES_REQUESTED", reviewOf, 2, "completed", "success", "CHANGES_REQUESTED"],
    ["still running", unfinished, 2, "in_progress", null, "PASS"],
    ["queued", unfinished, 2, "queued", null, "PASS"],
    ["failed on the newest attempt", unfinished, 3, "completed", "failure", "PASS"],
    ["cancelled on the newest attempt", unfinished, 3, "completed", "cancelled", "PASS"],
    // A run that uploaded its receipt may have published the verdict before a
    // later job failed or the run was cancelled.
    ["cancelled after its receipt", reviewOf, 2, "completed", "cancelled", "CHANGES_REQUESTED"],
    ["failed after its receipt", reviewOf, 2, "completed", "failure", "CHANGES_REQUESTED"],
    ["cancelled after a PASS receipt", reviewOf, 2, "completed", "cancelled", "PASS"],
    ["cancelled with an artifact listed", listed, 2, "completed", "cancelled", "PASS"],
    ["success without a receipt", unfinished, 2, "completed", "success", "PASS"],
    ["cancelled at a second attempt", startedOver, 2, "completed", "cancelled", "PASS"],
    [
      "failed after an upload that is no longer listed",
      unlisted,
      2,
      "completed",
      "failure",
      "PASS",
    ],
    ["cancelled during its upload", interrupted, 2, "completed", "cancelled", "PASS"],
    ...DOUBTFUL,
    ["failed at a second attempt", startedOver, 2, "completed", "failure", "PASS"],
  ]) {
    const f = fixture();
    f.add();
    const later = add(f, 25, attempt, "2020-01-01T00:00:01Z", status, conclusion);
    const kept = f.receipts.get(later.artifact.id);
    kept.verdict = verdict;
    f.restart(DCO, 2);
    const current = startedAgain(f, 3);
    const prior = latestPrior(f.t, current);
    assert.equal(prior.id, 25, label);
    assert.equal(await carry(f.t, current, prior), null, label);
  }
});

test("more than 20 reviews of superseded attempts in one history read are refused by name", () => {
  const f = fixture();
  f.add();
  for (let id = 40; id < 60; id += 1) unfinished(f, id, 2, LATER);
  const current = startedAgain(f, 3);
  assert.equal(latestPrior(f.t, current).id, 20);
  unfinished(f, 60, 2, LATER);
  assert.throws(() => latestPrior(f.t, current), {
    message: "superseded review run budget exceeded",
  });
});

test("a review whose DCO run cannot be read is not set aside: the read is refused", () => {
  const f = fixture();
  f.add();
  unfinished(f, 25, 2, "2020-01-01T00:00:01Z");
  const current = startedAgain(f, 3);
  for (const change of [
    { id: 1021 },
    { path: ".github/workflows/other.yml" },
    { run_attempt: 0 },
    { event: "push" },
    { repository: { id: 11 } },
  ]) {
    const path = `repos/example/repo/actions/runs/${DCO}`;
    const original = f.data.get(path);
    f.data.set(path, { ...original, ...change });
    assert.throws(() => latestPrior(f.t, current), JSON.stringify(change));
    f.data.set(path, original);
  }
  f.data.delete(`repos/example/repo/actions/runs/${DCO}`);
  assert.throws(() => latestPrior(f.t, current), /missing fixture/);
});

// The transport of a `decide`: every write and every status goes through the
// guard, as in the CLI, and the calls record the order.
function deciding(change = () => {}) {
  const f = fixture();
  const first = f.add();
  f.pr.labels = [{ name: "do-not-merge" }, { name: "claude-approved" }];
  const current = startedAgain(f);
  change(f, current);
  const record = f.t.recordStatus;
  f.t.recordStatus = (sha, fields) => {
    f.calls.push("status");
    record(sha, fields);
  };
  guardWrites(f.t, { identity }, () => f.calls.push("guard"));
  const effects = () => f.calls.filter((call) => ["guard", "status", REMOVAL].includes(call));
  return {
    f,
    first,
    current,
    effects,
    run: (build = () => current) => decide(f.t, { identity }, 30, build),
  };
}
const RED = { sha: identity.head.sha, state: "failure", context: "claude-approved" };
const decided = (f) => f.recorded.map(({ sha, state, context }) => ({ sha, state, context }));

test("decide: a carry removes nothing and decides no status", async () => {
  const d = deciding();
  const result = await d.run();
  assert.deepEqual(result.root, d.first.root);
  assert.equal(result.prior.id, 20);
  assert.deepEqual(d.effects(), []);
  assert.deepEqual(decided(d.f), []);
  assert.deepEqual(d.f.pr.labels, [{ name: "do-not-merge" }, { name: "claude-approved" }]);
});

test("decide: no carry removes the label and decides the failure status, after the decision's reads", async () => {
  for (const [label, change] of [
    ["a changed diff", (_f, current) => (current.identity.patch = commit(9))],
    ["an earlier CHANGES_REQUESTED", (f) => (f.receipts.get(200).verdict = "CHANGES_REQUESTED")],
    ["no earlier review", (f) => f.data.set(f.workflow, { total_count: 0, workflow_runs: [] })],
  ]) {
    const d = deciding(change);
    const result = await d.run();
    assert.equal(result.root, null, label);
    assert.deepEqual(d.effects(), ["guard", REMOVAL, "guard", "status"], label);
    assert.deepEqual(decided(d.f), [RED], label);
    assert.deepEqual(d.f.pr.labels, [{ name: "do-not-merge" }], label);
    // Nothing of the decision is read after the removal: the reads that follow
    // it are the removal's own two reads of the labels.
    const after = d.f.calls.slice(d.f.calls.indexOf(REMOVAL) + 1);
    assert.deepEqual(
      after.filter((call) => call !== "guard" && call !== "status"),
      ["repos/example/repo/pulls/7"],
      label,
    );
  }
});

test("decide: a decision that cannot be completed removes the approval and still fails", async () => {
  for (const [label, change, build, message] of [
    ["the history cannot be read", (f) => f.data.delete(f.workflow), undefined, /query error/],
    [
      "the earlier receipt's DCO attempt failed",
      (f) =>
        (f.data.get(`repos/example/repo/actions/runs/${DCO}/attempts/1`).conclusion = "failure"),
      undefined,
      /DCO not successful/,
    ],
    [
      "the running review's own receipt cannot be built",
      () => {},
      () => {
        throw new Error("invalid current execution");
      },
      /^Error: invalid current execution$/,
    ],
  ]) {
    const d = deciding(change);
    await assert.rejects(d.run(build), message, label);
    assert.deepEqual(d.effects(), ["guard", REMOVAL, "guard", "status"], label);
    assert.deepEqual(decided(d.f), [RED], label);
    assert.deepEqual(d.f.pr.labels, [{ name: "do-not-merge" }], label);
  }
  // A removal that GitHub did not carry out is named beside the first failure,
  // and no red status is handed on for a label that still stands.
  const d = deciding((f) => f.data.delete(f.workflow));
  d.f.t.mutate = () => {};
  await assert.rejects(d.run(), /query error; the approval was not removed: approval not removed/);
  assert.deepEqual(decided(d.f), []);
});

test("consumer A1: current carry requires an exact receipt and verified original full root", async () => {
  const f = admissionFixture();
  const old = receipt(20);
  old.identity.head.sha = commit(6);
  f.data.set(`repos/example/repo/compare/${commit(2)}...${commit(6)}`, {
    merge_base_commit: { sha: commit(3) },
  });
  const root = f.add(old, "2019-12-31T23:59:00Z").root;
  const current = f.receipts.get(300);
  Object.assign(current, { mode: "carry", selected: 0, root });
  assert.equal((await admit(f)).state, "admitted");
  f.data.get("repos/example/repo/actions/runs/20").run_attempt = 2;
  assert.equal((await admit(f)).state, "blocked");
});
test("A5/A7/consumer A1: receipts hashed from seven-character blob names carry, publish and admit when GitHub renders eight", async () => {
  const f = fixture(),
    first = f.add();
  f.t.diff = () => longDiff;
  assert.notEqual(hash(longDiff), f.receipts.get(200).identity.diff);
  assert.deepEqual(await carry(f.t, now, latestPrior(f.t, now)), first.root);
  const p = fixture();
  p.t.diff = () => longDiff;
  await publish(p.t, now, latestPrior(p.t, now), p.current.root);
  assert.equal(p.calls.at(-1), "POST:repos/example/repo/issues/7/labels");
  // The admission's first capture reads eight characters and every later read
  // seven, so the receipt check and the re-capture each meet a moved hash.
  const g = admissionFixture();
  let reads = 0;
  g.t.diff = () => (reads++ === 0 ? longDiff : diff);
  assert.equal((await admit(g)).state, "admitted");
  assert(reads >= 3);
});
// Each row names the refusal it reaches. A later check, or a read that the
// fixture does not answer, blocks the admission too.
const NO_RECEIPT = "run 30, attempt 1: latest review has no successful receipt";
for (const [name, change, reason] of [
  ["workflow", (f) => (f.current.run.workflow_id = 91), "wrong native workflow"],
  ["event", (f) => (f.current.run.event = "pull_request"), "wrong native workflow"],
  [
    "repo",
    // A copy: the fixture shares one repository object with the pull request.
    (f) => (f.current.run.repository = { ...f.current.run.repository, id: 999 }),
    "wrong native repository",
  ],
  [
    "PR",
    (f) => (f.receipts.get(300).identity.pr = 8),
    // The check has no message, so this is the text that Node gives it.
    "run 30, attempt 1: The expression evaluated to a falsy value:",
  ],
  [
    "head",
    (f) => {
      const other = receipt(40);
      other.identity.head.sha = commit(8);
      f.add(other, "2020-01-01T00:00:10Z");
    },
    "run 40, attempt 1: latest review belongs to another head",
  ],
  [
    "base",
    (f) => move(f, "base"),
    "run 30, attempt 1: review receipt does not match current PR/base/diff",
  ],
  [
    "base ref",
    (f) => (f.receipts.get(300).identity.base.ref = "feature/previous-base"),
    NO_RECEIPT,
  ],
  [
    "verdict",
    (f) => (f.receipts.get(300).verdict = "CHANGES_REQUESTED"),
    "run 30, attempt 1: native review verdict is not PASS",
  ],
  ["failed", (f) => (f.current.run.conclusion = "failure"), NO_RECEIPT],
  ["cancelled", (f) => (f.current.run.conclusion = "cancelled"), NO_RECEIPT],
  ["skipped", (f) => (f.current.run.conclusion = "skipped"), NO_RECEIPT],
  ["artifact", (f) => (f.current.artifact.expired = true), NO_RECEIPT],
  [
    "digest",
    (f) => (f.current.artifact.digest = null),
    "run 30, attempt 1: expected single-line string",
  ],
  [
    "model",
    (f) => (f.current.job.steps[1].conclusion = "skipped"),
    "run 30, attempt 1: model step failed",
  ],
  [
    "missing",
    (f) => f.data.set(f.workflow, { total_count: 0, workflow_runs: [] }),
    "native review run missing",
  ],
  [
    "failed rerun",
    (f) => {
      f.current.run.run_attempt = 2;
      f.current.run.conclusion = "failure";
    },
    "run 30, attempt 2: latest review has no successful receipt",
  ],
])
  test(`consumer A2/A3: ${name} refuses despite older PASS and approval marker`, async () => {
    const f = admissionFixture();
    f.add(receipt(20), "2019-12-31T23:59:00Z");
    f.pr.labels = [{ name: "claude-approved" }];
    f.pr.body = "<!-- mw-review-state PASS -->";
    assert.equal((await admit(f)).state, "admitted");
    change(f);
    assert.deepEqual(await admit(f), { state: "blocked", reason });
  });
test("consumer A3: latest pending is a wait and older current-patch PASS cannot approve", async () => {
  const f = admissionFixture();
  f.add(receipt(20), "2019-12-31T23:59:00Z");
  f.current.run.status = "in_progress";
  f.current.run.conclusion = null;
  assert.equal((await admit(f)).state, "pending");
});
for (const [movement, reason] of [
  ["head", "PR/base/diff changed during admission"],
  ["base", "PR/base/diff changed during admission"],
  ["attempt", "review history changed"],
  ["root", "review root artifact changed"],
])
  test(`consumer A4: ${movement} movement during native reads refuses`, async () => {
    const f = admissionFixture();
    const download = f.t.download;
    let calls = 0;
    f.t.download = async (...args) => {
      const value = await download(...args);
      if (++calls === 1) {
        if (movement === "head" || movement === "base") move(f, movement);
        if (movement === "attempt") f.current.run.run_attempt = 2;
        if (movement === "root") f.current.artifact.digest = `sha256:${"b".repeat(64)}`;
      }
      return value;
    };
    assert.deepEqual(await admit(f), {
      state: "blocked",
      reason: `run 30, attempt 1: ${reason}`,
    });
  });

// What the watcher reads beside the state and the reason: the run that the
// answer is about, and what that run's receipt said. `admitReview` gives its
// callers the state, the reason and a read failure, as before.
const answer = async (f) =>
  (await import("./review-receipt.ts")).reviewAnswer(repo.name, 7, commit(1), f.t);
test("the review answer names its run, with the verdict of a receipt that was read and null for a run that left none", async () => {
  const run = (conclusion, attempt = 1) => ({ id: 30, attempt, conclusion });
  const passed = admissionFixture();
  assert.deepEqual(await answer(passed), {
    state: "admitted",
    reason: "native PASS (run 30, attempt 1)",
    run: run("success"),
    verdict: "PASS",
  });
  assert.deepEqual(await admit(passed), {
    state: "admitted",
    reason: "native PASS (run 30, attempt 1)",
  });
  const running = admissionFixture();
  running.current.run.status = "in_progress";
  running.current.run.conclusion = null;
  assert.deepEqual(await answer(running), {
    state: "pending",
    reason: "native review pending (run 30, attempt 1)",
    run: run(null),
  });
  const withheld = admissionFixture();
  withheld.receipts.get(300).verdict = "CHANGES_REQUESTED";
  assert.deepEqual(await answer(withheld), {
    state: "blocked",
    reason: "run 30, attempt 1: native review verdict is not PASS",
    run: run("success"),
    verdict: "CHANGES_REQUESTED",
  });
  assert.deepEqual(await admit(withheld), {
    state: "blocked",
    reason: "run 30, attempt 1: native review verdict is not PASS",
  });
  for (const conclusion of ["failure", "cancelled"]) {
    const broken = admissionFixture();
    broken.current.run.run_attempt = 2;
    broken.current.run.conclusion = conclusion;
    assert.deepEqual(await answer(broken), {
      state: "blocked",
      reason: "run 30, attempt 2: latest review has no successful receipt",
      run: run(conclusion, 2),
      verdict: null,
    });
  }
  // No review run on this head: the answer is about no run.
  const none = admissionFixture();
  none.data.set(none.workflow, { total_count: 0, workflow_runs: [] });
  assert.deepEqual(await answer(none), {
    state: "blocked",
    reason: "native review run missing",
  });
});

test("consumer A8: ambient gh authentication also supplies the artifact download", async (t) => {
  const dir = owned(t),
    bytes = archive(dir);
  const { chmodSync } = await import("node:fs");
  const { delimiter } = await import("node:path");
  writeFileSync(
    join(dir, "gh"),
    '#!/bin/sh\n[ "$1 $2" = "auth token" ] || exit 1\nprintf "stored-test-token"\n',
  );
  chmodSync(join(dir, "gh"), 0o755);
  const env = {
    PATH: process.env.PATH,
    GH_TOKEN: process.env.GH_TOKEN,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  };
  const original = globalThis.fetch;
  try {
    process.env.PATH = `${dir}${delimiter}${env.PATH}`;
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    let calls = 0;
    globalThis.fetch = async (_url, options) => {
      if (++calls === 1) {
        assert.equal(options.headers.Authorization, "Bearer stored-test-token");
        return new Response(null, {
          status: 302,
          headers: { location: "https://artifact.example/receipt" },
        });
      }
      assert.equal(options.headers, undefined);
      return new Response(bytes);
    };
    const { transport } = await import("./review-receipt.ts");
    assert.deepEqual(await transport(repo.name, 7).download(1, hash(bytes)), receipt());
  } finally {
    globalThis.fetch = original;
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

// Invented comments of one pull request, in the pages that GitHub would serve.
const note = (id, login, body) => ({ id, user: { login }, body });
const CLA_PROMPT = note(31, BOT, "Thank you for your submission. Please sign our CLA.");
const TOFU_PLAN = note(32, BOT, "<!-- tofu-plan -->\n### OpenTofu plan\nNo changes.");
function commenting(pages, unreadablePage = 0) {
  const writes = [];
  const t = {
    api: (path) => {
      const page = /^repos\/example\/repo\/issues\/7\/comments\?per_page=100&page=(\d+)$/.exec(
        path,
      );
      assert(page, `unexpected read ${path}`);
      if (Number(page[1]) === unreadablePage) throw new Error("page unreadable");
      return pages[Number(page[1]) - 1] ?? [];
    },
    mutate: (method, path, fields) => void writes.push([method, path, fields]),
  };
  return { t, writes };
}
const POSTED = [
  "POST",
  "repos/example/repo/issues/7/comments",
  { body: `${SUMMARY_MARKER}\nnew summary` },
];
const edited = (id) => [
  "PATCH",
  `repos/example/repo/issues/comments/${id}`,
  { body: `${SUMMARY_MARKER}\nnew summary` },
];

test("a review with no summary of its own posts one comment and edits no other comment of its account", () => {
  const unmarked = note(
    30,
    BOT,
    "✅ Claude review: no blockers — an earlier summary without the marker.",
  );
  const c = commenting([[unmarked, CLA_PROMPT, TOFU_PLAN]]);
  postSummary(c.t, repo.name, 7, "new summary");
  assert.deepEqual(c.writes, [POSTED]);
});

test("a review edits its own summary by id below newer comments of its account, on a later page too", () => {
  const own = note(30, BOT, `${SUMMARY_MARKER}\nold summary`);
  const below = commenting([[own, CLA_PROMPT, TOFU_PLAN]]);
  postSummary(below.t, repo.name, 7, "new summary");
  assert.deepEqual(below.writes, [edited(30)]);
  const first = Array.from({ length: 100 }, (_, i) => note(100 + i, "maintainer", "a remark"));
  const later = commenting([first, [note(300, BOT, `${SUMMARY_MARKER}\r\nold`), TOFU_PLAN]]);
  postSummary(later.t, repo.name, 7, "new summary");
  assert.deepEqual(later.writes, [edited(300)]);
  // Of several summaries the newest is the one that later reviews keep editing.
  const several = commenting([[own, note(40, BOT, `${SUMMARY_MARKER}\nnewer`), CLA_PROMPT]]);
  postSummary(several.t, repo.name, 7, "new summary");
  assert.deepEqual(several.writes, [edited(40)]);
});

test("a comment that starts with the marker under another account, or carries it below the first line, is not the review's", () => {
  const c = commenting([
    [
      note(30, "contributor", `${SUMMARY_MARKER}\nnot a review`),
      note(31, BOT, `A quotation:\n${SUMMARY_MARKER}\nold summary`),
      note(32, BOT, `${SUMMARY_MARKER} and more words on the line`),
    ],
  ]);
  postSummary(c.t, repo.name, 7, "new summary");
  assert.deepEqual(c.writes, [POSTED]);
});

test("a page of comments that cannot be read ends the summary before any write", () => {
  const first = Array.from({ length: 100 }, (_, i) => note(100 + i, "maintainer", "a remark"));
  const c = commenting([first, []], 2);
  assert.throws(() => postSummary(c.t, repo.name, 7, "new summary"), /page unreadable/);
  const malformed = commenting([{ message: "Server Error" }]);
  assert.throws(() => postSummary(malformed.t, repo.name, 7, "new summary"), /comments unreadable/);
  assert.deepEqual([c.writes, malformed.writes], [[], []]);
});

// The `summary` command against a stand-in for gh. `behaviour` names what the
// stand-in refuses: nothing, the write (in GitHub's words, in many words or
// in none), or the second page of comments.
function summaryCommand(t, behaviour, pages) {
  const dir = owned(t);
  writeFileSync(join(dir, "review-summary.md"), "new summary\n");
  writeFileSync(join(dir, "state.json"), JSON.stringify({ directory: dir }));
  writeFileSync(join(dir, "pages.json"), JSON.stringify(pages));
  writeFileSync(
    join(dir, "fake-gh.mjs"),
    `import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const dir = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
appendFileSync(join(dir, "calls.log"), JSON.stringify(args) + "\\n");
if (args[0] !== "api") process.exit(1);
if (args[1] === "--method") {
  if (${JSON.stringify(behaviour)} === "nothing") process.exit(0);
  if (${JSON.stringify(behaviour)} === "wordy") process.stderr.write("\\na\\tb" + "x".repeat(300) + "\\n");
  if (${JSON.stringify(behaviour)} !== "locked") process.exit(1);
  process.stdout.write('{"message":"Unable to create comment because issue is locked."}');
  process.stderr.write("gh: Unable to create comment because issue is locked. (HTTP 403)\\ngh: a second line\\n");
  process.exit(1);
}
const page = Number(/[?&]page=(\\d+)$/.exec(args[1])?.[1]);
if (${JSON.stringify(behaviour)} === "unreadable" && page === 2) {
  process.stdout.write("HTTP/1.1 502 Bad Gateway\\nContent-Type: application/json\\r\\n\\r\\n{}");
  process.exit(1);
}
process.stdout.write("HTTP/1.1 200 OK\\nContent-Type: application/json\\r\\n\\r\\n");
process.stdout.write(JSON.stringify(JSON.parse(readFileSync(join(dir, "pages.json"), "utf8"))[page - 1] ?? []));
`,
  );
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "fake-gh.mjs")}" "$@"\n`,
    { mode: 0o755 },
  );
  const result = spawnSync(process.execPath, [SCRIPT, "summary"], {
    env: {
      ...process.env,
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      GH_TOKEN: "fixture-token",
      GITHUB_OUTPUT: "",
      REVIEW_CONTEXT: "",
      REPO: repo.name,
      PR: "7",
      HAS_CLAUDE_AUTH: "true",
      REVIEW_STATE: join(dir, "state.json"),
    },
    encoding: "utf8",
  });
  const writes = readFileSync(join(dir, "calls.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((call) => call[1] === "--method");
  return { result, writes };
}

test("the summary command writes the marked summary through gh, to its own comment when there is one", (t) => {
  const body = `body=${SUMMARY_MARKER}\nnew summary\n`;
  const none = summaryCommand(t, "nothing", [[CLA_PROMPT, TOFU_PLAN]]);
  assert.equal(none.result.status, 0, none.result.stderr);
  assert.deepEqual(none.writes, [
    ["api", "--method", "POST", "repos/example/repo/issues/7/comments", "-f", body],
  ]);
  const own = note(30, BOT, `${SUMMARY_MARKER}\nold summary`);
  const one = summaryCommand(t, "nothing", [[own, CLA_PROMPT, TOFU_PLAN]]);
  assert.equal(one.result.status, 0, one.result.stderr);
  assert.deepEqual(one.writes, [
    ["api", "--method", "PATCH", "repos/example/repo/issues/comments/30", "-f", body],
  ]);
});

test("a write that GitHub refuses ends the summary command with GitHub's words on one line", (t) => {
  const locked = summaryCommand(t, "locked", [[CLA_PROMPT]]);
  assert.equal(locked.result.status, 1);
  assert.equal(
    locked.result.stderr,
    "review-reuse: GitHub response unreadable for POST repos/example/repo/issues/7/comments (gh: Unable to create comment because issue is locked. (HTTP 403))\n",
  );
  // The reason is cut at 200 characters with a control character as a space, and a failure that printed nothing keeps its old words.
  const wordy = summaryCommand(t, "wordy", [[CLA_PROMPT]]);
  assert.match(wordy.result.stderr, /^review-reuse: [^\n]* \(a bx{197}\)\n$/);
  const silent = summaryCommand(t, "silent", [[CLA_PROMPT]]);
  assert.match(silent.result.stderr, /^review-reuse: [^\n]* \(gh failed\)\n$/);
});

test("the summary command writes nothing and exits 1 when a page of comments cannot be read", (t) => {
  const first = Array.from({ length: 100 }, (_, i) => note(100 + i, "maintainer", "a remark"));
  const unreadable = summaryCommand(t, "unreadable", [first, []]);
  assert.equal(unreadable.result.status, 1);
  assert.match(unreadable.result.stderr, /^review-reuse: GitHub answered 502 for [^\n]*\n$/);
  assert.deepEqual(unreadable.writes, []);
});
