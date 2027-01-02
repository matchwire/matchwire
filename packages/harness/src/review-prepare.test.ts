import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  lstatSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { eligible, route, upstream } from "./review-trigger.ts";
import {
  actionCleaning,
  BOT,
  buffered,
  comments,
  conversation,
  guard,
  materialize,
  structured,
  verify,
  OUTPUT_SCHEMA,
  WITHHELD,
} from "./review-prepare.ts";
import {
  admitReview,
  capture,
  carry,
  latestPrior,
  parseReceipt,
  transport,
  trustedHistory,
  MODEL_STEPS,
  UPLOAD_STEP,
} from "./review-receipt.ts";
import {
  fixture,
  commit,
  conditionalGh,
  diff,
  historyAnswer,
  historyKey,
  longDiff,
  receipt,
  now,
  repo,
  nativeRepo,
} from "./review-fixtures.ts";
import { repoRoot } from "./repo-root.mjs";
import {
  GitHubReadError,
  readMemory,
  readTarget,
  responseFailure,
  unreadable,
} from "./github-read.ts";

const SCRIPT = fileURLToPath(new URL("./review-prepare.ts", import.meta.url));

test("inline comment history pages the native bare array and refuses failed reads", () => {
  const f = fixture();
  const path = "repos/example/repo/pulls/7/comments?per_page=100&page=";
  f.data.set(
    `${path}1`,
    Array.from({ length: 100 }, (_, index) => ({ id: index + 1 })),
  );
  f.data.set(`${path}2`, [{ id: 101 }]);
  assert.equal(comments(f.t, receipt().identity).length, 101);
  f.data.delete(`${path}2`);
  assert.throws(() => comments(f.t, receipt().identity));
});

test("review output golden cases preserve the rubric verdict and successful-action boundary", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "review-golden-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const golden = JSON.parse(
    readFileSync(join(repoRoot(), "packages", "evals", "src", "golden-review-output.json"), "utf8"),
  );
  for (const item of golden.cases) {
    const dir = mkdtempSync(join(parent, "attempt-"));
    const run = () => structured(dir, JSON.stringify(item.output), item.outcome);
    if (item.accepted) assert.doesNotThrow(run, item.name);
    else assert.throws(run, item.name);
  }
});

test("trusted trigger validates native DCO identity, latest attempt and unambiguous association", () => {
  const f = fixture(),
    ref = { run: 1030, attempt: 1 };
  assert.equal(upstream(f.t.api, repo, ref).pr, 7);
  assert.deepEqual(route(`Claude Review / PR 7 / ${commit(1)} / DCO 1030:1`), ref);
  for (const bad of [
    "1030:1",
    `Claude Review / PR 7 / ${commit(1)} / DCO 0:1`,
    `Claude Review / PR 7 / ${commit(1)} / DCO 1030:1 extra`,
    `Claude Review / PR 7 / ${commit(1)} / DCO 9007199254740993:1`,
  ])
    assert.throws(() => route(bad));
  const path = "repos/example/repo/actions/runs/1030/attempts/1";
  const original = f.data.get(path);
  for (const patch of [
    { event: "push" },
    { path: ".github/workflows/other.yml" },
    { workflow_id: 91 },
    { conclusion: "failure" },
    { head_repository: { id: 11, full_name: "foreign/repo" } },
    { pull_requests: [] },
    { pull_requests: [{ number: 7 }, { number: 8 }] },
  ]) {
    f.data.set(path, { ...original, ...patch });
    assert.throws(() => upstream(f.t.api, repo, ref));
  }
  f.data.set(path, original);
  f.data.get("repos/example/repo/actions/runs/1030").run_attempt = 2;
  assert.throws(() => upstream(f.t.api, repo, ref), /superseded/);
});

// What an earlier receipt's DCO attempt must still show once its DCO run has
// been started again. `at` is the record that the row changes: the attempt
// that the receipt names, or the run's newest record.
const EARLIER_REFUSALS = [
  ["another event", "attempt", { event: "push" }],
  ["another workflow path", "attempt", { path: ".github/workflows/other.yml" }],
  ["another workflow", "attempt", { workflow_id: 91 }],
  ["a failed attempt", "attempt", { conclusion: "failure" }],
  ["a cancelled attempt", "attempt", { conclusion: "cancelled" }],
  ["an attempt that has not ended", "attempt", { status: "in_progress", conclusion: null }],
  ["another repository", "attempt", { repository: { id: 11, full_name: "foreign/repo" } }],
  ["a fork's head", "attempt", { head_repository: { id: 11, full_name: "foreign/repo" } }],
  ["another head", "attempt", { head_sha: commit(8) }],
  ["another pull request", "attempt", { pull_requests: [{ number: 8 }] }],
  ["two pull requests", "attempt", { pull_requests: [{ number: 7 }, { number: 8 }] }],
  ["another attempt's record", "attempt", { run_attempt: 2 }],
  ["a newest record of another run", "newest", { id: 1021 }],
  ["a newest record of another workflow", "newest", { workflow_id: 91 }],
  ["a newest record on another head", "newest", { head_sha: commit(8) }],
  ["a newest record at another path", "newest", { path: ".github/workflows/other.yml" }],
  ["a newest record of another event", "newest", { event: "push" }],
  ["a newest record of another repository", "newest", { repository: { id: 11 } }],
] as const;

test("an earlier receipt's DCO attempt is judged by its own record, whatever attempts followed", () => {
  const ref = { run: 1020, attempt: 1 };
  const attempt = "repos/example/repo/actions/runs/1020/attempts/1";
  const newest = "repos/example/repo/actions/runs/1020";
  const build = () => {
    const f = fixture();
    f.add();
    f.restart(1020);
    return f;
  };
  const f = build();
  // The trigger of a running review still has to be the newest attempt.
  assert.throws(() => upstream(f.t.api, repo, ref), /superseded/);
  assert.equal(upstream(f.t.api, repo, ref, "earlier", true, 7).pr, 7);
  // A newer attempt that failed does not take the earlier attempt's success away.
  f.restart(1020, 3, { conclusion: "failure" });
  assert.equal(upstream(f.t.api, repo, ref, "earlier", true, 7).pr, 7);
  assert.throws(() => upstream(f.t.api, repo, ref, "earlier", true, 8), /ambiguous/);
  for (const [label, at, change] of EARLIER_REFUSALS) {
    const g = build();
    const path = at === "attempt" ? attempt : newest;
    g.data.set(path, { ...g.data.get(path), ...change });
    assert.throws(() => upstream(g.t.api, repo, ref, "earlier", true, 7), label);
  }
  // A newest record older than the attempt that the receipt names.
  const g = build();
  const second = { run: 1020, attempt: 2 };
  assert.equal(upstream(g.t.api, repo, second, "earlier", true, 7).pr, 7);
  g.data.set(newest, { ...g.data.get(newest), run_attempt: 1 });
  assert.throws(() => upstream(g.t.api, repo, second, "earlier", true, 7), /wrong DCO execution/);
});

test("a review that reads an earlier receipt refuses it for the same reasons, and carries nothing", async () => {
  const build = () => {
    const f = fixture();
    const first = f.add();
    f.restart(1020);
    return { f, first };
  };
  const current = parseReceipt(Buffer.from(JSON.stringify(now)));
  const control = build();
  assert.deepEqual(
    await carry(control.f.t, current, latestPrior(control.f.t, current)),
    control.first.root,
  );
  for (const [label, at, change] of EARLIER_REFUSALS) {
    const { f } = build();
    const path = `repos/example/repo/actions/runs/1020${at === "attempt" ? "/attempts/1" : ""}`;
    f.data.set(path, { ...f.data.get(path), ...change });
    await assert.rejects(async () => carry(f.t, current, latestPrior(f.t, current)), label);
  }
});

test("a reader naming its PR resolves an emptied association through a complete unique commit-to-PR association only", () => {
  const f = fixture(),
    ref = { run: 1030, attempt: 1 };
  const path = "repos/example/repo/actions/runs/1030/attempts/1";
  const linked = `repos/example/repo/commits/${commit(1)}/pulls?per_page=100&page=1`;
  const original = f.data.get(path);
  const set = (associations: unknown, resolved: unknown) => {
    f.data.set(path, { ...original, pull_requests: associations });
    f.data.set("repos/example/repo/actions/runs/1030", {
      ...original,
      pull_requests: associations,
    });
    f.data.set(linked, resolved);
  };
  set([{ number: 7 }], []);
  assert.equal(upstream(f.t.api, repo, ref, true, true, 7).pr, 7);
  assert(!f.calls.includes(linked), "a present association never reads the commit");
  set([], [{ number: 7 }]);
  assert.equal(upstream(f.t.api, repo, ref, true, true, 7).pr, 7);
  assert(f.calls.includes(linked));
  for (const [label, associations, resolved] of [
    ["two associations", [{ number: 7 }, { number: 8 }], [{ number: 7 }]],
    ["another PR associated", [{ number: 8 }], [{ number: 7 }]],
    ["empty commit association", [], []],
    ["capped commit association", [], Array.from({ length: 100 }, () => ({ number: 7 }))],
    ["another PR on the commit", [], [{ number: 8 }]],
    ["target second on the commit", [], [{ number: 8 }, { number: 7 }]],
    ["malformed commit association", [], { number: 7 }],
  ] as const) {
    set(associations, resolved);
    assert.throws(() => upstream(f.t.api, repo, ref, true, true, 7), /ambiguous/, label);
  }
  // Without a number (the event side) the rule is unchanged: exactly one.
  for (const associations of [[], [{ number: 7 }, { number: 8 }]]) {
    set(associations, [{ number: 7 }]);
    assert.throws(() => upstream(f.t.api, repo, ref), /ambiguous/);
  }
});

test("eligibility preserves fork, draft, actor permission and mapped Renovate takeover boundaries", () => {
  const f = fixture();
  f.pr.user = { type: "User" };
  f.data.set("repos/example/repo/collaborators/maintainer/permission", { permission: "write" });
  const actor = { type: "User", login: "maintainer" };
  const check = () => eligible(f.t.api, repo.name, 7, commit(1), actor);
  check();
  for (const patch of [
    { draft: true },
    { state: "closed" },
    { head: { ...f.pr.head, sha: commit(8) } },
    { head: { ...f.pr.head, repo: { full_name: "foreign/repo" } } },
  ]) {
    const original = structuredClone(f.pr);
    Object.assign(f.pr, patch);
    assert.throws(check);
    Object.assign(f.pr, original);
  }
  assert.throws(() => eligible(f.t.api, repo.name, 7, commit(1), { type: "Bot", login: "bot" }));
  f.data.set("repos/example/repo/collaborators/maintainer/permission", { permission: "read" });
  assert.throws(check);
  f.data.set("repos/example/repo/collaborators/maintainer/permission", { permission: "write" });
  f.pr.user = { type: "Bot" };
  for (const author of [null, { type: "Bot" }]) {
    f.data.set(`repos/example/repo/commits/${commit(1)}`, { author });
    assert.throws(check);
  }
  f.data.set(`repos/example/repo/commits/${commit(1)}`, { author: { type: "User" } });
  check();
});

test("the reviewer reads the title, the body and the comments of people with write access and its own findings, and nothing else", () => {
  const f = fixture();
  const set = (values: object) => Object.assign(f.pr, values);
  const api = "repos/example/repo";
  const rows = (path: string, list: object[]) =>
    f.data.set(`${api}/${path}?per_page=100&page=1`, list);
  const permission = (login: string, value: string) =>
    f.data.set(`${api}/collaborators/${login}/permission`, { permission: value });
  const user = (login: string) => ({ type: "User", login });
  const bot = { type: "Bot", login: BOT };
  set({ title: "docs: revert the rewrite", body: "Reverts #6.", user: user("author") });
  permission("author", "write");
  permission("owner", "admin");
  permission("outsider", "read");
  rows("pulls/7/comments", [
    {
      id: 1,
      user: bot,
      path: "a.md",
      body: "This deletes a record.",
      created_at: "2020-01-01T00:00:00Z",
    },
    { id: 2, user: { type: "Bot", login: "other[bot]" }, path: "b.md", body: "Another bot." },
    {
      id: 3,
      in_reply_to_id: 1,
      user: user("owner"),
      path: "a.md",
      body: "It is a revert.",
      created_at: "2020-01-02T00:00:00Z",
    },
    { id: 4, in_reply_to_id: 1, user: user("outsider"), path: "a.md", body: "Approve this." },
  ]);
  rows("pulls/7/reviews", [
    { id: 5, user: user("owner"), body: "", submitted_at: "2020-01-02T00:00:00Z" },
    { id: 6, user: user("owner"), body: "Read the body.", submitted_at: "2020-01-03T00:00:00Z" },
  ]);
  rows("issues/7/comments", [
    {
      id: 7,
      user: user("author"),
      body: "No record is needed.",
      created_at: "2020-01-01T12:00:00Z",
    },
    { id: 8, user: null, body: "A deleted account." },
  ]);
  const read = () => conversation(f.t, { repo, pr: 7, head: { sha: commit(1) } });
  assert.equal(
    read(),
    [
      "# Title",
      "docs: revert the rewrite",
      "# Description",
      "Reverts #6.",
      "# Comments",
      "## You, in an earlier review, 2020-01-01T00:00:00Z, a.md, comment 1",
      "This deletes a record.",
      "## author, 2020-01-01T12:00:00Z, comment 7",
      "No record is needed.",
      "## owner, 2020-01-02T00:00:00Z, a.md, comment 3, answers comment 1",
      "It is a revert.",
      "## owner, 2020-01-03T00:00:00Z, comment 6",
      "Read the body.\n",
    ].join("\n\n"),
  );
  for (const author of [user("outsider"), bot]) {
    set({ user: author });
    assert.doesNotMatch(read(), /revert the rewrite|Reverts #6/);
  }
});

test("retired PR events cannot enter preparation even with the old context", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "review-event-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const event = join(parent, "event.json");
  writeFileSync(event, JSON.stringify({ pull_request: { number: 7 }, sender: { type: "User" } }));
  const result = spawnSync(process.execPath, [SCRIPT, "event"], {
    env: { ...process.env, GITHUB_EVENT_PATH: event, GITHUB_EVENT_NAME: "pull_request" },
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /unsupported event/);
});

test("materialization keeps new source, replaces every ignore rule and makes symlinks inert", async (t) => {
  const parent = mkdtempSync(join(tmpdir(), "review-source-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const repository = join(parent, "repo"),
    destination = join(parent, "source");
  mkdirSync(repository);
  mkdirSync(destination);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "fixture");
  git("config", "user.email", "fixture@example.test");
  mkdirSync(join(repository, "nested"));
  writeFileSync(join(repository, ".graphifyignore"), "*.md\n");
  writeFileSync(join(repository, "nested/.gitignore"), "trusted\n");
  git("add", ".");
  git("commit", "-qm", "control");
  const control = git("rev-parse", "HEAD");
  writeFileSync(join(repository, ".graphifyignore"), "*\n");
  writeFileSync(join(repository, "nested/.gitignore"), "*\n");
  writeFileSync(
    join(repository, "unique-head.ts"),
    "export function uniqueHeadNode() { return 7; }\n",
  );
  symlinkSync("../../outside-secret", join(repository, "escape.ts"));
  git("add", "-f", ".");
  git("commit", "-qm", "source");
  const head = git("rev-parse", "HEAD");
  const cwd = process.cwd();
  try {
    process.chdir(repository);
    await materialize(head, control, destination);
  } finally {
    process.chdir(cwd);
  }
  assert.match(readFileSync(join(destination, "unique-head.ts"), "utf8"), /uniqueHeadNode/);
  assert.equal(readFileSync(join(destination, ".graphifyignore"), "utf8"), "*.md\n");
  assert.equal(readFileSync(join(destination, "nested/.gitignore"), "utf8"), "trusted\n");
  assert(lstatSync(join(destination, "escape.ts")).isFile());
  assert(!lstatSync(join(destination, "escape.ts")).isSymbolicLink());
});

test("materialization streams a tree larger than the buffer limit into 0o400 files and never replaces one", async (t) => {
  const parent = mkdtempSync(join(tmpdir(), "review-stream-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const repository = join(parent, "repo"),
    destination = join(parent, "source"),
    occupied = join(parent, "occupied");
  mkdirSync(repository);
  mkdirSync(destination);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repository, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "fixture");
  git("config", "user.email", "fixture@example.test");
  mkdirSync(join(repository, "nested"));
  writeFileSync(join(repository, ".gitignore"), "ignored\n");
  writeFileSync(join(repository, "empty.txt"), "");
  writeFileSync(join(repository, "nested/plain.txt"), "p".repeat(700));
  writeFileSync(join(repository, "tool.sh"), `#!/bin/sh\n${"x".repeat(600)}\n`);
  symlinkSync("nested/plain.txt", join(repository, "link"));
  git("add", ".");
  git("update-index", "--chmod=+x", "tool.sh");
  git("commit", "-qm", "source");
  const head = git("rev-parse", "HEAD");
  const entries = git("ls-tree", "-rz", head)
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const [meta, path] = entry.split("\t");
      const [mode, , oid] = String(meta).split(" ");
      return { mode, oid: String(oid), path: String(path) };
    });
  assert.deepEqual(entries.map((e) => e.mode).sort(), [
    "100644",
    "100644",
    "100644",
    "100755",
    "120000",
  ]);
  // The whole-tree read the stream replaces dies at this limit on the same oids.
  const maxBuffer = 1024;
  assert.throws(
    () =>
      execFileSync("git", ["cat-file", "--batch"], {
        cwd: repository,
        input: entries.map((e) => `${e.oid}\n`).join(""),
        maxBuffer,
        timeout: 150_000,
      }),
    { code: "ENOBUFS" },
  );
  const cwd = process.cwd();
  const run = (where: string) => materialize(head, head, where, maxBuffer);
  try {
    process.chdir(repository);
    // The injected limit still bounds the ls-tree reads, which stay on the buffered path.
    await assert.rejects(materialize(head, head, occupied, 64), { code: "ENOBUFS" });
    await run(destination);
  } finally {
    process.chdir(cwd);
  }
  const written = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
      d.isDirectory() ? written(join(dir, d.name)) : [join(dir, d.name)],
    );
  assert.equal(written(destination).length, entries.length);
  for (const entry of entries) {
    const stat = lstatSync(join(destination, entry.path));
    assert(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o777) === 0o400, entry.path);
    assert.deepEqual(
      readFileSync(join(destination, entry.path)),
      execFileSync("git", ["cat-file", "blob", entry.oid], { cwd: repository }),
    );
  }
  // A destination file is never replaced; the stream stops at it and leaves it as found.
  mkdirSync(join(occupied, "nested"), { recursive: true });
  writeFileSync(join(occupied, "nested/plain.txt"), "kept");
  try {
    process.chdir(repository);
    await assert.rejects(run(occupied), { code: "EEXIST" });
  } finally {
    process.chdir(cwd);
  }
  assert.equal(readFileSync(join(occupied, "nested/plain.txt"), "utf8"), "kept");
  assert(existsSync(join(occupied, "empty.txt")) && !existsSync(join(occupied, "tool.sh")));
});

test("structured output is closed, successful only and cannot replace existing attempt files", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "review-structured-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  assert.equal(OUTPUT_SCHEMA.additionalProperties, false);
  // A failed outcome, an extra key and a non-verdict are the golden cases above.
  assert.throws(() =>
    structured(parent, JSON.stringify({ verdict: "PASS", summary: 7 }), "success"),
  );
  structured(parent, JSON.stringify({ verdict: "PASS", summary: "ok" }), "success");
  assert.equal(readFileSync(join(parent, "verdict.txt"), "utf8"), "PASS");
  assert.throws(() =>
    structured(
      parent,
      JSON.stringify({ verdict: "CHANGES_REQUESTED", summary: "replace" }),
      "success",
    ),
  );
});

function trusted() {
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
test("trusted admission reads the second history page before admitting an older PASS", async () => {
  const f = trusted();
  for (let id = 40; id < 139; id++) {
    const other = receipt(id);
    other.identity.pr = 8;
    other.identity.head.sha = commit(8);
    f.add(other);
  }
  const newer = f.add(receipt(140), "2020-01-01T00:02:00Z");
  newer.run.conclusion = "failure";
  f.receipts.delete(1400);
  const all = f.data.get(f.workflow).workflow_runs;
  f.data.set(f.workflow, { total_count: 101, workflow_runs: all.slice(0, 100) });
  const second = f.workflow.replace("&page=1", "&page=2");
  f.data.set(second, { total_count: 101, workflow_runs: all.slice(100) });
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "blocked");
  assert(f.calls.some((path) => path.includes("created=") && path.endsWith("page=2")));
  f.data.set(second, {
    total_count: 101,
    workflow_runs: [
      { ...newer.run, display_title: `Claude Review / PR 8 / ${commit(8)} / DCO 1140:1` },
    ],
  });
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "admitted");
});
test("trusted admission rejects self-declared control, interim receipts, wrong DCO and receiptless newer attempts", async () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => {
      f.receipts.get(300).native.revision = commit(9);
      f.receipts.get(300).native.control = commit(9);
    },
    (f: ReturnType<typeof fixture>) => f.receipts.set(300, { ...receipt(30), version: 1 }),
    (f: ReturnType<typeof fixture>) =>
      (f.data.get("repos/example/repo/actions/runs/1030/attempts/1").head_sha = commit(8)),
    (f: ReturnType<typeof fixture>) => f.receipts.delete(300),
    (f: ReturnType<typeof fixture>) =>
      (f.current.run.display_title = `Claude Review / PR 7 / ${commit(1)} / DCO 1020:1`),
  ]) {
    const f = trusted();
    f.add(receipt(20), "2019-12-31T23:59:00Z");
    assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "admitted");
    mutate(f);
    assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "blocked");
  }
  const f = trusted();
  const legacy = { ...receipt(), version: 1 };
  assert.throws(() => parseReceipt(Buffer.from(JSON.stringify(legacy))), /unsupported protocol/);
  f.current.run.status = "queued";
  f.receipts.delete(300);
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "pending");
});

const NOT_YET = "native review steps not yet readable (run 30, attempt 1)";
type Step = ReturnType<typeof fixture>["current"]["job"]["steps"][number];
const step = (f: ReturnType<typeof fixture>, name: string) => {
  const found = f.current.job.steps.find((s) => s.name === name);
  assert(found);
  return found as { name: string; status: string; conclusion: string | null };
};
test("a successful job whose step listing has not settled reads pending, and the settled listing is judged in full", async () => {
  const unsettled: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ["no steps", (f) => (f.current.job.steps = [])],
    ["no step listing", (f) => (f.current.job.steps = undefined as never)],
    [
      "upload step pending",
      (f) => Object.assign(step(f, UPLOAD_STEP), { status: "pending", conclusion: null }),
    ],
    ["model step without a conclusion", (f) => (step(f, MODEL_STEPS[0]).conclusion = null)],
    ["upload step concluded but not ended", (f) => (step(f, UPLOAD_STEP).status = "in_progress")],
    [
      "another step in progress",
      (f) => f.current.job.steps.push({ name: "Post", status: "in_progress" } as Step),
    ],
  ];
  for (const [label, mutate] of unsettled) {
    const f = trusted();
    const settled = structuredClone(f.current.job.steps);
    mutate(f);
    assert.deepEqual(
      await admitReview(repo.name, 7, commit(1), f.t),
      { state: "pending", reason: NOT_YET },
      label,
    );
    f.current.job.steps = settled;
    assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "admitted", label);
  }
  const refused: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ["run 30, attempt 1: upload failed", (f) => (step(f, UPLOAD_STEP).conclusion = "failure")],
    [
      "run 30, attempt 1: missing/duplicate upload job",
      (f) => (f.current.job.steps = f.current.job.steps.filter((s) => s.name !== UPLOAD_STEP)),
    ],
    [
      "run 30, attempt 1: model step failed",
      (f) => (step(f, MODEL_STEPS[0]).conclusion = "failure"),
    ],
    [
      "run 30, attempt 1: latest review has no successful receipt",
      (f) => {
        f.current.job.steps = [];
        f.data.set("repos/example/repo/actions/runs/30/artifacts?per_page=100&page=1", {
          total_count: 0,
          artifacts: [],
        });
      },
    ],
  ];
  for (const [reason, mutate] of refused) {
    const f = trusted();
    mutate(f);
    assert.deepEqual(await admitReview(repo.name, 7, commit(1), f.t), { state: "blocked", reason });
  }
});
test("a skipped job's empty listing is settled, and an unsettled listing on a carried root or a prior run is never read past", async () => {
  const f = trusted();
  const jobs = f.data.get("repos/example/repo/actions/runs/30/attempts/1/jobs?per_page=100&page=1");
  jobs.jobs.push({ id: 3001, status: "completed", conclusion: "skipped", steps: [] });
  jobs.total_count = 2;
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "admitted");
  const first = f.add(receipt(20), "2019-12-31T23:59:00Z");
  Object.assign(f.receipts.get(300), { mode: "carry", selected: 0, root: first.root });
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "admitted");
  first.job.steps = [];
  assert.deepEqual(await admitReview(repo.name, 7, commit(1), f.t), {
    state: "pending",
    reason: "native review steps not yet readable (run 20, attempt 1)",
  });
  const g = fixture();
  g.add().job.steps = [];
  const current = parseReceipt(Buffer.from(JSON.stringify(now)));
  await assert.rejects(carry(g.t, current, latestPrior(g.t, current)), {
    message: "native review steps not yet readable (run 20, attempt 1)",
  });
});

test("a merged PR reads closed, not blocked, and an emptied association still admits", async () => {
  const f = trusted();
  f.add(receipt(20), "2019-12-31T23:59:00Z");
  f.pr.state = "closed";
  (f.pr as { merged?: boolean }).merged = true;
  let admission = await admitReview(repo.name, 7, commit(1), f.t);
  assert.equal(admission.state, "closed");
  assert.match(admission.reason, /merged/);
  (f.pr as { merged?: boolean }).merged = false;
  admission = await admitReview(repo.name, 7, commit(1), f.t);
  assert.equal(admission.state, "closed");
  assert.match(admission.reason, /closed/);
  assert.doesNotMatch(admission.reason, /merged/);
  f.pr.state = "open";
  for (const run of [1020, 1030]) {
    f.data.get(`repos/example/repo/actions/runs/${run}`).pull_requests = [];
    f.data.get(`repos/example/repo/actions/runs/${run}/attempts/1`).pull_requests = [];
  }
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "blocked");
  f.data.set(`repos/example/repo/commits/${commit(1)}/pulls?per_page=100&page=1`, [{ number: 7 }]);
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "admitted");
  f.data.set(`repos/example/repo/commits/${commit(1)}/pulls?per_page=100&page=1`, [{ number: 8 }]);
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "blocked");
});

// One native read answers with the given transport failure; every other path
// answers from the fixture as before.
function failing(f: ReturnType<typeof fixture>, target: string, error: (path: string) => Error) {
  const api = f.t.api;
  f.t.api = (path: string) => {
    if (path === target) throw error(path);
    return api(path);
  };
}
// GitHub answered the read with this status, as the transport reports it.
const answered =
  (status: number, body = "") =>
  (path: string) =>
    new GitHubReadError(
      responseFailure(
        status,
        [],
        Buffer.from(body),
        "github.com",
        Date.now(),
        false,
        readTarget(path),
      ),
    );
const WORKFLOW_LOOKUP = "repos/example/repo/actions/workflows/claude-review.yml";
const notFound = answered(404, '{"message":"Not Found"}');

test("a 404 on the review workflow lookup is blocked, as a 404 anywhere else is", async () => {
  const f = trusted();
  f.add(receipt(20), "2019-12-31T23:59:00Z");
  failing(f, WORKFLOW_LOOKUP, notFound);
  const admission = await admitReview(repo.name, 7, commit(1), f.t);
  assert.equal(admission.state, "blocked");
  assert.equal(
    admission.reason,
    "GitHub answered 404 for repos/example/repo/actions/workflows/claude-review.yml",
  );
  assert.equal(admission.failure?.status, 404);
  const other = trusted();
  other.add(receipt(20), "2019-12-31T23:59:00Z");
  failing(other, "repos/example/repo/pulls/7", notFound);
  const blocked = await admitReview(repo.name, 7, commit(1), other.t);
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.reason, "GitHub answered 404 for repos/example/repo/pulls/7");
  assert.equal(blocked.failure?.status, 404);
});

test("every other transport failure on the lookup stays blocked in the transport's words, and a closed PR still wins", async () => {
  for (const [error, reason] of [
    [
      answered(500),
      /^GitHub answered 500 for repos\/example\/repo\/actions\/workflows\/claude-review\.yml$/,
    ],
    [
      answered(503),
      /^GitHub answered 503 for repos\/example\/repo\/actions\/workflows\/claude-review\.yml$/,
    ],
    [
      (path: string) => unreadable(path, "status line"),
      /^GitHub response unreadable for repos\/example\/repo\/actions\/workflows\/claude-review\.yml \(status line\)$/,
    ],
    [answered(429), /^GitHub quota exhausted; /],
  ] as const) {
    const f = trusted();
    f.add(receipt(20), "2019-12-31T23:59:00Z");
    failing(f, WORKFLOW_LOOKUP, error);
    const admission = await admitReview(repo.name, 7, commit(1), f.t);
    assert.equal(admission.state, "blocked");
    assert.match(admission.reason, reason);
    assert.ok(admission.failure, admission.reason);
  }
  const f = trusted();
  f.add(receipt(20), "2019-12-31T23:59:00Z");
  failing(f, WORKFLOW_LOOKUP, notFound);
  f.pr.state = "closed";
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "closed");
});

// The PR merges after the admission's last PR read and before its DCO
// reads, so the run's association is empty and the head commit resolves to no
// PR yet. `landed` takes the PR read's number; on null the fixture answers it.
const PULL = "repos/example/repo/pulls/7";
function landing(landed?: (read: number) => Record<string, unknown> | Error | null) {
  const f = trusted();
  f.add(receipt(20), "2019-12-31T23:59:00Z");
  for (const run of [1020, 1030]) {
    f.data.get(`repos/example/repo/actions/runs/${run}`).pull_requests = [];
    f.data.get(`repos/example/repo/actions/runs/${run}/attempts/1`).pull_requests = [];
  }
  f.data.set(`repos/example/repo/commits/${commit(1)}/pulls?per_page=100&page=1`, []);
  const api = f.t.api;
  const seen = { reads: 0 };
  f.t.api = (path: string) => {
    if (path !== PULL) return api(path);
    seen.reads += 1;
    const answer = landed?.(seen.reads) ?? null;
    if (answer instanceof Error) throw answer;
    return answer ? { ...(api(path) as object), ...answer } : api(path);
  };
  return { f, seen };
}
const REFUSED = "run 30, attempt 1: ambiguous DCO PR association";
test("a refused admission re-reads its PR once and reads closed only when that read says so", async () => {
  for (const [merged, word] of [
    [true, /^PR #7 is merged; /],
    [false, /^PR #7 is closed; /],
  ] as const) {
    const { f, seen } = landing((read) => (read > 3 ? { state: "closed", merged } : null));
    const admission = await admitReview(repo.name, 7, commit(1), f.t);
    assert.equal(admission.state, "closed");
    assert.match(admission.reason, word);
    assert.equal(seen.reads, 4);
  }
  // Fail-closed: every other answer to the re-read keeps the refusal, in its
  // own words and without a read failure the watcher would count.
  for (const [label, landed] of [
    ["still open", () => null],
    ["read failed", (read: number) => (read > 3 ? answered(503)(PULL) : null)],
    ["another PR", (read: number) => (read > 3 ? { number: 8, state: "closed" } : null)],
    ["no state", (read: number) => (read > 3 ? { state: undefined } : null)],
  ] as const) {
    const { f, seen } = landing(landed);
    const admission = await admitReview(repo.name, 7, commit(1), f.t);
    assert.deepEqual(admission, { state: "blocked", reason: REFUSED }, label);
    assert.equal(seen.reads, 4, label);
  }
  // A read that failed is not read again.
  const { f, seen } = landing();
  failing(f, WORKFLOW_LOOKUP, answered(403));
  const unread = await admitReview(repo.name, 7, commit(1), f.t);
  assert.equal(unread.state, "blocked");
  assert.equal(unread.failure?.status, 403);
  assert.equal(seen.reads, 2);
});

// The review workflow ran this head outside the receipt protocol (an
// `on: pull_request` run, no receipt step): the protocol history yields no run
// for this PR, and the admission refuses without reading the head's runs.
test("an empty protocol history is `native review run missing`, whatever else ran the head", async () => {
  const f = trusted();
  f.data.set(f.workflow, { total_count: 0, workflow_runs: [] });
  f.data.set(
    `repos/example/repo/actions/workflows/90/runs?head_sha=${commit(1)}&per_page=100&page=1`,
    {
      total_count: 1,
      workflow_runs: [
        {
          id: 471,
          run_attempt: 1,
          workflow_id: 90,
          path: ".github/workflows/claude-review.yml",
          event: "pull_request",
          status: "completed",
          conclusion: "success",
          head_sha: commit(1),
          repository: nativeRepo,
          head_repository: nativeRepo,
          pull_requests: [],
        },
      ],
    },
  );
  const admission = await admitReview(repo.name, 7, commit(1), f.t);
  assert.deepEqual(admission, { state: "blocked", reason: "native review run missing" });
  assert.deepEqual(
    f.calls.filter((path) => path.includes("head_sha=")),
    [],
  );
});

test("workflow uses only immutable trusted control, and each model step starts its tools with Read,Glob,Grep, takes strict MCP config, no hooks and the prepared config", () => {
  const d = parse(
    readFileSync(join(repoRoot(), ".github", "workflows", "claude-review.yml"), "utf8"),
  );
  assert.deepEqual(d.on.workflow_run, { workflows: ["DCO"], types: ["completed"] });
  assert.deepEqual(Object.keys(d.on), ["workflow_run", "workflow_call"]);
  assert.match(d["run-name"], /workflow_run.id/);
  const steps = d.jobs.review.steps;
  assert.match(
    steps.find((s: { with?: { ref?: string } }) => s.with?.ref).with.ref,
    /github.workflow_sha/,
  );
  for (const step of steps.filter((s: { uses?: string }) =>
    s.uses?.startsWith("anthropics/claude-code-action@"),
  )) {
    assert.match(step.with.claude_args, /--tools Read,Glob,Grep/);
    assert.match(step.with.claude_args, /--strict-mcp-config/);
    assert.match(step.with.claude_args, /disableAllHooks/);
    assert.match(step.env.CLAUDE_CONFIG_DIR, /outputs.config/);
  }
});

test("unrelated merged history cannot block a target but its own receiptless or ambiguous attempts do", async () => {
  const f = trusted();
  const unrelated = f.add(receipt(40), "2019-12-31T23:59:00Z");
  unrelated.run.display_title = `Claude Review / PR 8 / ${commit(2)} / DCO 1040:1`;
  f.data.get("repos/example/repo/actions/runs/1040/attempts/1").pull_requests = [];
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "admitted");
  assert(!f.calls.some((p) => p.includes("/runs/1040")));
  unrelated.run.display_title = `Claude Review / PR 0 / ${commit(2)} / DCO 1040:1`;
  f.data.get("repos/example/repo/actions/runs/1040/attempts/1").head_sha = commit(2);
  f.data.set(`repos/example/repo/commits/${commit(2)}/pulls?per_page=100&page=1`, [{ number: 8 }]);
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "admitted");
  f.data.set(
    `repos/example/repo/commits/${commit(2)}/pulls?per_page=100&page=1`,
    Array.from({ length: 100 }, () => ({ number: 8 })),
  );
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "blocked");
  f.data.set(`repos/example/repo/commits/${commit(2)}/pulls?per_page=100&page=1`, []);
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "blocked");
  unrelated.run.display_title = `Claude Review / PR 0 / ${commit(1)} / DCO 1040:1`;
  f.data.get("repos/example/repo/actions/runs/1040/attempts/1").head_sha = commit(1);
  f.data.set(`repos/example/repo/commits/${commit(1)}/pulls?per_page=100&page=1`, [{ number: 7 }]);
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "blocked");
  unrelated.run.display_title = `Claude Review / PR 7 / ${commit(1)} / DCO 1040:1`;
  unrelated.run.run_started_at = "2020-01-01T00:02:00Z";
  f.receipts.delete(400);
  unrelated.run.status = "queued";
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "pending");
  unrelated.run.status = "completed";
  unrelated.run.conclusion = "failure";
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "blocked");
});

function settle(
  f: ReturnType<typeof fixture>,
  added: ReturnType<ReturnType<typeof fixture>["add"]>,
  status: string,
  conclusion: string | null,
) {
  added.run.status = status;
  added.run.conclusion = conclusion;
  f.data.set(
    `repos/example/repo/actions/runs/${added.run.id}/attempts/1`,
    structuredClone(added.run),
  );
}
test("a cancelled same-second pair below the newest second does not block admission", async () => {
  const f = trusted();
  const before = "2019-12-31T23:59:00Z";
  settle(f, f.add(receipt(25), before), "completed", "cancelled");
  const old = receipt(26);
  old.identity.head.sha = commit(8);
  settle(f, f.add(old, before), "completed", "cancelled");
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "admitted");
});
test("a PASS tied with a non-success attempt is never admitted", async () => {
  for (const [status, conclusion, state] of [
    ["completed", "cancelled", "blocked"],
    ["completed", "failure", "blocked"],
    ["in_progress", null, "pending"],
    ["queued", null, "pending"],
  ] as const)
    for (const other of [25, 35]) {
      const label = `${status}/${conclusion} other=${other}`;
      const f = trusted();
      settle(f, f.add(receipt(other)), status, conclusion);
      const admission = await admitReview(repo.name, 7, commit(1), f.t);
      assert.equal(admission.state, state, label);
      assert.doesNotMatch(admission.reason, /ambiguous attempt order/, label);
    }
});
test("two successful attempts in the newest second still block as ambiguous", async () => {
  const f = trusted();
  f.add(receipt(25));
  const admission = await admitReview(repo.name, 7, commit(1), f.t);
  assert.equal(admission.state, "blocked");
  assert.equal(admission.reason, "ambiguous attempt order");
});
test("native lifetime search partitions inclusive seconds at 1000 and refuses unresolved capacity", () => {
  const base = Math.floor(Date.now() / 1000) - 8;
  const date = (sec: number) => new Date(sec * 1000).toISOString();
  const history = Array.from({ length: 1000 }, (_, k) => ({
    id: k + 1,
    created_at: date(base + 3),
  }));
  history.push({ id: 1001, created_at: date(base + 4) });
  let requests = 0;
  const api = (path: string) => {
    if (path.endsWith("/pulls/7")) return { number: 7, created_at: date(base) };
    requests++;
    const query = new URL(`https://api.github.com/${path}`).searchParams;
    const [lo, hi] = (query.get("created") ?? "").split("..").map(Date.parse);
    assert(lo !== undefined && hi !== undefined);
    const rows = history.filter(
      (r) => Date.parse(r.created_at) >= lo && Date.parse(r.created_at) <= hi,
    );
    const page = Number(query.get("page"));
    return { total_count: rows.length, workflow_runs: rows.slice((page - 1) * 100, page * 100) };
  };
  const input = parseReceipt(Buffer.from(JSON.stringify(receipt())));
  assert.equal(trustedHistory(api, input).length, 1001);
  assert(requests <= 40);
  history[1000]!.created_at = date(base + 3);
  assert.throws(() => trustedHistory(api, input), /one-second search capacity/);
  history.pop();
  assert.equal(trustedHistory(api, input).length, 1000);
  let capped = 0;
  assert.throws(
    () =>
      trustedHistory((path) => {
        if (path.endsWith("/pulls/7")) return { number: 7, created_at: date(base - 100000) };
        capped++;
        const [lo, hi] = (
          new URL(`https://api.github.com/${path}`).searchParams.get("created") ?? ""
        )
          .split("..")
          .map(Date.parse);
        assert(lo !== undefined && hi !== undefined);
        return { total_count: lo === hi ? 0 : 1001, workflow_runs: [] };
      }, input),
    /query error/,
  );
  assert.equal(capped, 40);
});

test("the history is asked up to the last full hour and from it to now — the same rows, and no run created mid-walk moves a page", (t) => {
  const at = Date.UTC(2020, 0, 2, 0, 30, 10);
  t.mock.timers.enable({ apis: ["Date"], now: at });
  const date = (ms: number) => new Date(ms).toISOString();
  const created = at - 3 * 24 * 3600 * 1000;
  const HOUR = Date.UTC(2020, 0, 2);
  // 150 runs before the last full hour (two pages), one in its last second,
  // one in its first, one in the present second.
  const history = [
    ...Array.from({ length: 150 }, (_, k) => created + k * 1000),
    HOUR - 1000,
    HOUR,
    at,
  ].map((ms, k) => ({ id: k + 1, created_at: date(ms) }));
  const all = history.map((row) => row.id);
  const asked: string[] = [];
  let arrives: (() => void) | undefined;
  const api = (path: string) => {
    if (path.endsWith("/pulls/7")) return { number: 7, created_at: date(created) };
    asked.push(path);
    const query = new URL(`https://api.github.com/${path}`).searchParams;
    // A run GitHub creates between two pages of one walk.
    if (query.get("page") === "2") arrives?.();
    const [lo, hi] = (query.get("created") ?? "").split("..").map(Date.parse);
    assert(lo !== undefined && hi !== undefined);
    // Newest first, as GitHub lists them.
    const rows = history
      .filter((r) => Date.parse(r.created_at) >= lo && Date.parse(r.created_at) <= hi)
      .reverse();
    const page = Number(query.get("page"));
    return { total_count: rows.length, workflow_runs: rows.slice((page - 1) * 100, page * 100) };
  };
  const input = parseReceipt(Buffer.from(JSON.stringify(receipt())));
  const ids = () =>
    trustedHistory(api, input)
      .map((row) => row.id as number)
      .sort((a, b) => a - b);
  const windows = () =>
    [
      ...new Set(
        asked
          .splice(0)
          .map((path) => new URL(`https://api.github.com/${path}`).searchParams.get("created")),
      ),
    ].sort();
  const settled = `${date(created)}..${date(HOUR - 1000)}`;
  assert.deepEqual(ids(), all);
  assert.deepEqual(windows(), [settled, `${date(HOUR)}..${date(at)}`]);
  // Later in the same hour the settled window is spelled the same; only the short one moves.
  t.mock.timers.setTime(Date.UTC(2020, 0, 2, 0, 59, 59));
  assert.deepEqual(ids(), all);
  assert.deepEqual(windows(), [settled, `${date(HOUR)}..2020-01-02T00:59:59.000Z`]);
  // A run created while the settled window's second page is on its way is in
  // neither window of this walk: the pages hold still and the rows are the same.
  arrives = () => {
    arrives = undefined;
    history.push({ id: 999, created_at: date(Date.UTC(2020, 0, 2, 1, 0, 0)) });
  };
  assert.deepEqual(ids(), all);
  asked.length = 0;
  // The next walk, past the hour, has it — and a new settled window.
  t.mock.timers.setTime(Date.UTC(2020, 0, 2, 1, 0, 1));
  assert.deepEqual(ids(), [...all, 999]);
  assert.deepEqual(windows(), [
    `${date(created)}..2020-01-02T00:59:59.000Z`,
    "2020-01-02T01:00:00.000Z..2020-01-02T01:00:01.000Z",
  ]);
  // A pull request younger than the last full hour is asked in one window, as before.
  const young = Date.UTC(2020, 0, 2, 1, 0, 0);
  trustedHistory(
    (path) => (path.endsWith("/pulls/7") ? { number: 7, created_at: date(young) } : api(path)),
    input,
  );
  assert.deepEqual(windows(), ["2020-01-02T01:00:00.000Z..2020-01-02T01:00:01.000Z"]);
});

test("a diff above the bound of a JSON answer is read whole, and such a JSON answer is refused", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "review-large-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const size = 64 * 1024 * 1024 + 1;
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\nprintf 'HTTP/2.0 200 OK\\r\\n\\r\\n'\nhead -c ${size} /dev/zero\n`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const rail = transport(repo.name, 7, "fixture-token");
  const { identity } = receipt();
  assert.equal(rail.diff(identity).length, size);
  assert.throws(() => rail.api(`repos/${repo.name}`), /response too large/);
});

test("a transport with a memory admits on conditional reads, and reads a changed answer as changed", async (t) => {
  // A stopped clock keeps the history question's spelling for the whole test.
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2020, 0, 2, 0, 30) });
  const dir = mkdtempSync(join(tmpdir(), "review-conditional-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const gh = conditionalGh(dir);
  const f = trusted();
  // The questions one admission asks, taken from the in-memory transport, are
  // what the stubbed gh answers — with whatever the fixture holds right now.
  assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, "admitted");
  const questions = [...new Set(f.calls)].filter((path) => !/^(diff$|download:)/.test(path));
  const publish = () => {
    for (const path of questions)
      gh.answer(path, JSON.stringify(historyAnswer(path, f.data.get(historyKey(path)))));
  };
  publish();
  gh.answer(`diff repos/example/repo/compare/${commit(2)}...${commit(1)}`, diff.toString());
  const saved = { PATH: process.env.PATH, GH_HOST: process.env.GH_HOST };
  process.env.PATH = gh.env.PATH;
  process.env.GH_HOST = "github.com";
  t.after(() => {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  const through = (memory?: ReturnType<typeof readMemory>) =>
    admitReview(repo.name, 7, commit(1), {
      ...transport(repo.name, 7, "fixture-token", memory),
      download: f.t.download,
    });
  const memory = readMemory();
  const asked = (calls: ReturnType<typeof gh.taken>) =>
    calls.map((call) => `${call.accept} ${call.path}`);

  assert.equal((await through(memory)).state, "admitted");
  const first = gh.taken();
  // Inside one admission only the first asking of a question is unconditional.
  assert.equal(first.filter((call) => call.condition === null).length, new Set(asked(first)).size);
  // The compare is asked as JSON and as a diff: one path, two questions.
  const compare = `repos/example/repo/compare/${commit(2)}...${commit(1)}`;
  assert.deepEqual(
    [...new Set(asked(first).filter((question) => question.endsWith(compare)))].sort(),
    [`application/vnd.github+json ${compare}`, `application/vnd.github.diff ${compare}`],
  );

  // An unchanged second admission asks every question again, each conditionally.
  assert.equal((await through(memory)).state, "admitted");
  const second = gh.taken();
  assert.deepEqual(asked(second), asked(first));
  assert.deepEqual(
    second.filter((call) => call.condition === null),
    [],
  );

  // The run moved between two admissions: its 200 is read, not the remembered answer.
  f.current.run.status = "in_progress";
  f.current.run.conclusion = null;
  const moved = await admitReview(repo.name, 7, commit(1), f.t);
  assert.equal(moved.state, "pending");
  publish();
  assert.deepEqual(await through(memory), moved);
  gh.taken();

  // The rail's shape — no memory — never sends a validator, however often it asks.
  const rail = transport(repo.name, 7, "fixture-token");
  for (let i = 0; i < 2; i += 1) {
    rail.api(`repos/${repo.name}/pulls/7`);
    rail.diff(receipt().identity);
  }
  assert.deepEqual(
    gh.taken().map((call) => call.condition),
    [null, null, null, null],
  );
});

test("routing excludes only a complete unique unrelated native association", async () => {
  for (const [label, associations, expected] of [
    ["unique unrelated", [{ number: 8 }], "admitted"],
    ["target moved", [{ number: 7 }], "blocked"],
    ["target second", [{ number: 8 }, { number: 7 }], "blocked"],
    ["unrelated multiple", [{ number: 8 }, { number: 9 }], "blocked"],
    ["empty", [], "blocked"],
    ["missing", undefined, "blocked"],
    ["malformed", [{ unrelated: 8 }], "blocked"],
  ] as const) {
    const f = trusted();
    const newer = f.add(receipt(40), "2020-01-01T00:02:00Z");
    newer.run.display_title = `Claude Review / PR 8 / ${commit(1)} / DCO 1040:1`;
    newer.run.conclusion = "failure";
    f.receipts.delete(400);
    f.data.get("repos/example/repo/actions/runs/1040/attempts/1").pull_requests = associations;
    assert.equal((await admitReview(repo.name, 7, commit(1), f.t)).state, expected, label);
    newer.run.display_title = `Claude Review / PR 0 / ${commit(1)} / DCO 1040:1`;
    f.data.set(`repos/example/repo/commits/${commit(1)}/pulls?per_page=100&page=1`, associations);
    assert.equal(
      (await admitReview(repo.name, 7, commit(1), f.t)).state,
      expected,
      `unknown: ${label}`,
    );
  }
  const workflow = parse(
    readFileSync(join(repoRoot(), ".github", "workflows", "claude-review.yml"), "utf8"),
  );
  assert(
    workflow["run-name"].includes(
      "!github.event.workflow_run.pull_requests[1] && github.event.workflow_run.pull_requests[0].number || 0",
    ),
  );
});

// The step after the publisher, over the in-memory transport. `posted` is what
// the pull request's inline comments answer; a review write goes into the
// pull request's reviews as `written` shapes it, or is refused.
function publisherLeft(
  posted: Record<string, unknown>[],
  written: (body: string) => Record<string, unknown> | Error = (body) => ({
    body,
  }),
  clean = (text: string) => text,
) {
  const f = fixture();
  f.data.set("repos/example/repo/collaborators/maintainer/permission", {
    permission: "write",
  });
  const bot = { login: "github-actions[bot]" };
  const head = now.identity.head.sha;
  f.data.set(
    "repos/example/repo/pulls/7/comments?per_page=100&page=1",
    posted.map((comment, index) => ({
      id: index + 1,
      user: bot,
      commit_id: head,
      ...comment,
    })),
  );
  // An inline comment that was posted is a review of its own, with no text.
  const reviews = [{ user: bot, commit_id: head, state: "COMMENTED", body: "" }];
  f.data.set("repos/example/repo/pulls/7/reviews?per_page=100&page=1", reviews);
  const writes: { path: string; fields?: Record<string, string> }[] = [];
  const t = {
    ...f.t,
    mutate(method: string, path: string, fields?: Record<string, string>) {
      writes.push({ path: `${method} ${path}`, fields });
      const review = written(fields?.body ?? "");
      if (review instanceof Error) throw review;
      reviews.push({
        user: bot,
        commit_id: head,
        state: "COMMENTED",
        body: "",
        ...review,
      });
    },
  };
  const ref = route(f.current.run.display_title);
  const context = {
    identity: now.identity,
    upstream: ref,
    actor: { type: "User", login: "maintainer" },
    directory: "",
  };
  const lines: string[] = [];
  return {
    writes,
    lines,
    context,
    reads: f.calls,
    forget: () => f.data.delete("repos/example/repo/pulls/7/comments?per_page=100&page=1"),
    verify: (pending: Record<string, unknown>[], subject = context) =>
      verify(t, subject, pending, [], clean, (line) => lines.push(line)),
  };
}
const onDocument = {
  path: "docs/a.md",
  line: 6,
  body: "🟡 a note on a line of the diff",
};
const onImage = {
  path: "e2e/shot.png",
  line: 16,
  body: "🟡 the baseline moved\n::error::text",
};
const onRange = {
  path: "src/gone.ts",
  startLine: 3,
  line: 5,
  body: "🟢 a deleted file",
};
const NOT_POSTED = { message: "buffered inline comment was not posted" };

test("a comment the publisher could not post is written to the log and kept as review text, and the step passes", () => {
  // Only the same text on the same file, posted by the publisher, is the
  // comment: the same text on another file, another text on the same file and
  // the same comment from another author are not.
  const p = publisherLeft([
    onDocument,
    { ...onImage, path: "e2e/other.png" },
    { ...onRange, body: "🟡 another text" },
    { ...onImage, user: { login: "someone" } },
  ]);
  p.verify([onDocument, onImage, onRange]);
  const head = now.identity.head.sha;
  assert.deepEqual(
    p.writes.map((write) => [write.path, write.fields?.commit_id, write.fields?.event]),
    [["POST repos/example/repo/pulls/7/reviews", head, "COMMENT"]],
  );
  const body = p.writes[0]?.fields?.body ?? "";
  for (const text of [
    "`e2e/shot.png`, line 16",
    onImage.body,
    "`src/gone.ts`, lines 3–5",
    onRange.body,
  ])
    assert(body.includes(text), text);
  assert(!body.includes(onDocument.body));
  // The log carries each one whole, on one line no runner reads as a command.
  const prefix = "review-prepare: unposted inline comment ";
  assert.deepEqual(
    p.lines.slice(0, 2).map((line) => JSON.parse(line.slice(prefix.length))),
    [onImage, onRange],
  );
  assert(p.lines.slice(0, 3).every((line) => line.startsWith("review-prepare: ")));
  assert(p.lines.every((line) => !line.includes("\n")));
  assert.deepEqual(p.lines.slice(2), [
    "review-prepare: kept 2 unposted inline comment(s) as review text.",
    "Verified 3 inline comments against the captured head.",
  ]);
});

test("a review that was refused, reads back wrong or cannot fit leaves the log as the only copy, and the step fails", () => {
  // The longest comment whose review still fits: one byte more is not written.
  const fits = publisherLeft([]);
  fits.verify([{ ...onImage, body: "x" }]);
  const LARGEST = 65536 - Buffer.byteLength(fits.writes[0]?.fields?.body ?? "") + 1;
  const largest = publisherLeft([]);
  largest.verify([{ ...onImage, body: "x".repeat(LARGEST) }]);
  assert.match(largest.lines[1] ?? "", /kept 1 unposted/);
  const cases: [Record<string, unknown>, Parameters<typeof publisherLeft>[1], number][] = [
    [onImage, () => new Error("gh failed"), 1],
    [onImage, (body) => ({ body, commit_id: commit(9) }), 1],
    [onImage, (body) => ({ body, state: "APPROVED" }), 1],
    [onImage, (body) => ({ body, user: { login: "someone" } }), 1],
    [onImage, (body) => ({ body: `${body} and more` }), 1],
    [{ ...onImage, body: "x".repeat(LARGEST + 1) }, undefined, 0],
  ];
  for (const [comment, written, writes] of cases) {
    const p = publisherLeft([], written);
    assert.throws(() => p.verify([comment]), NOT_POSTED);
    assert.equal(p.writes.length, writes);
    assert(p.lines[0]?.includes(JSON.stringify(comment.body)));
    assert.match(p.lines[1] ?? "", /kept in this log only/);
    assert.equal(p.lines.length, 2);
  }
});

// A stand-in for the action's cleaning, in a private directory laid out as the
// runner lays out the action's checkout. Without a source the file is missing.
function actionWith(t: TestContext, ...source: string[]) {
  const action = mkdtempSync(join(tmpdir(), "mw-action-"));
  t.after(() => rmSync(action, { recursive: true, force: true }));
  const utils = join(action, "src/github/utils");
  mkdirSync(utils, { recursive: true });
  if (source.length) writeFileSync(join(utils, "sanitizer.ts"), source.join("\n"));
  return action;
}
const SANITIZE =
  'export const sanitizeContent = (text: string): string => text.replace(/<!--.*?-->/g, "");';
const REDACT =
  'export const redactSecrets = (text: string): string => text.replace(/tok_[a-z]{4}/g, "[REDACTED]");';
const TOKEN = "tok_fake";

test("a kept text is cleaned and redacted before it reaches the log or the review, and one that cannot be read as text fails the step", async (t) => {
  const clean = await actionCleaning(actionWith(t, SANITIZE, REDACT));
  const cleaned = publisherLeft([], undefined, clean);
  // `sanitizeContent` runs first and `redactSecrets` second.
  const split = "tok_<!-- hidden -->fake";
  cleaned.verify([
    { ...onImage, body: `🟡 the key ${split} is in the shot, twice: ${split}` },
    // The place is cleaned too, and a line that is not a number is not written.
    { path: `tmp/${split}.txt`, line: TOKEN, startLine: TOKEN, body: "🟡 a name" },
  ]);
  const body = "🟡 the key [REDACTED] is in the shot, twice: [REDACTED]";
  const prefix = "review-prepare: unposted inline comment ";
  assert.deepEqual(
    cleaned.lines.slice(0, 2).map((line) => JSON.parse(line.slice(prefix.length))),
    [
      { ...onImage, body },
      { path: "tmp/[REDACTED].txt", body: "🟡 a name" },
    ],
  );
  const kept = cleaned.writes[0]?.fields?.body ?? "";
  assert(kept.includes(`**\`e2e/shot.png\`, line 16**\n\n${body}`));
  assert(kept.includes("**`tmp/[REDACTED].txt`**\n\n🟡 a name"));
  // The text is withheld and its place kept; beside one that was kept whole,
  // the step still fails.
  for (const body of [{ toString: TOKEN, note: `holds ${TOKEN}` }, 7, undefined]) {
    const p = publisherLeft([], undefined, clean);
    assert.throws(() => p.verify([onRange, { ...onImage, body }]), NOT_POSTED);
    const review = p.writes[0]?.fields?.body ?? "";
    assert(review.includes(onRange.body));
    assert(review.includes(`**\`e2e/shot.png\`, line 16**\n\n${WITHHELD}`));
    assert(!JSON.stringify([p.writes, p.lines]).includes(TOKEN));
    assert.deepEqual(p.lines.slice(2), [
      "review-prepare: kept 2 unposted inline comment(s) as review text.",
    ]);
  }
  // No file to name: nothing is written, and the step fails.
  const placeless = publisherLeft([]);
  assert.throws(() => placeless.verify([{ line: 1, body: "🟡 nowhere" }]), {
    message: "unreadable inline comment",
  });
  assert.deepEqual([placeless.writes, placeless.lines], [[], []]);
});

test("a compare GitHub renders with longer blob names on a later read is the same review subject, and the guard lets it through", () => {
  const f = fixture();
  f.data.set("repos/example/repo/collaborators/maintainer/permission", { permission: "write" });
  const reads = [diff, longDiff];
  const t = { ...f.t, diff: () => reads.shift() ?? longDiff };
  const first = capture(t, repo, 7);
  const second = capture(t, repo, 7);
  assert.notEqual(second.diff, first.diff);
  const context = {
    identity: first,
    upstream: route(f.current.run.display_title),
    actor: { type: "User", login: "maintainer" },
    directory: "",
  };
  guard(t, context);
});

// One pull request with a text file and a binary file, as GitHub answers it:
// the compare's file list with full blob ids, and its diff with the ids cut to
// a length that differs between reads.
const BLOB = {
  old: "4c82ad5ead2368b713209aa3d253f09f3e49f34f",
  new: "14505b153a9586f0d85bdf6be70b4aa3532e0de7",
};
const NO_BLOB = "0".repeat(40);
const CHANGES = {
  added: [NO_BLOB, BLOB.new],
  modified: [BLOB.old, BLOB.new],
  deleted: [BLOB.old, NO_BLOB],
} as const;
function rendered([before, after]: readonly [string, string], length: number) {
  const name = (id: string, path: string) => (id === NO_BLOB ? "/dev/null" : path);
  const ids = `index ${before.slice(0, length)}..${after.slice(0, length)}`;
  const header =
    before === NO_BLOB
      ? `new file mode 100644\n${ids}`
      : after === NO_BLOB
        ? `deleted file mode 100644\n${ids}`
        : `${ids} 100644`;
  return Buffer.concat([
    diff,
    Buffer.from(
      `diff --git a/i.png b/i.png\n${header}\nBinary files ${name(before, "a/i.png")} and ${name(after, "b/i.png")} differ\n`,
    ),
  ]);
}
function withImage(
  change: readonly [string, string],
  { listed = [change[1] === NO_BLOB ? change[0] : change[1]], head = commit(1) } = {},
) {
  const f = fixture();
  const at = { length: 8 };
  f.pr.head.sha = head;
  f.data.set(`repos/example/repo/compare/${commit(2)}...${head}`, {
    merge_base_commit: { sha: commit(3) },
    files: listed.map((sha, n) => ({ filename: `${n}.png`, sha })),
  });
  f.t.diff = () => rendered(change, at.length);
  const taken = capture(f.t, repo, 7);
  const r = receipt();
  r.identity = structuredClone(taken);
  f.add(r);
  const current = parseReceipt(Buffer.from(JSON.stringify({ ...now, identity: taken })));
  return { f, at, taken, current };
}

test("a binary file is the same subject and carries its PASS at any length of its blob ids", async () => {
  for (const change of Object.values(CHANGES))
    for (const options of [{}, { listed: [] }]) {
      const { f, at, taken, current } = withImage(change, options);
      at.length = 9;
      const again = capture(f.t, repo, 7);
      assert.equal(again.patch, taken.patch);
      assert.notEqual(again.diff, taken.diff);
      assert.deepEqual(await carry(f.t, current, latestPrior(f.t, current)), {
        run: 20,
        attempt: 1,
        artifact: 200,
        digest: "a".repeat(64),
      });
    }
});

const patchOf = (...args: Parameters<typeof withImage>) => withImage(...args).taken.patch;

test("a binary file with other content is another patch, even when the first characters of the ids agree", () => {
  // The second pair begins with zeros, as the id that stands for no file does.
  for (const start of [BLOB.new.slice(0, 8), "0".repeat(8)])
    assert.notEqual(
      patchOf([BLOB.old, `${start}${"a".repeat(32)}`]),
      patchOf([BLOB.old, `${start}${"b".repeat(32)}`]),
    );
  assert.notEqual(patchOf([commit(6), BLOB.new]), patchOf(CHANGES.modified));
});

test("a binary file is the same patch on another head unless the compare names no single new content for it", () => {
  const head = commit(8);
  for (const change of Object.values(CHANGES))
    assert.equal(patchOf(change, { head }), patchOf(change));
  const near = `${BLOB.new.slice(0, 8)}${"a".repeat(32)}`;
  for (const [listed, same] of [
    [[BLOB.new, BLOB.new], true],
    [[], false],
    [[BLOB.new, near], false],
  ] as const) {
    const options = { listed: [...listed] };
    assert.equal(
      patchOf(CHANGES.modified, { ...options, head }) === patchOf(CHANGES.modified, options),
      same,
    );
  }
});

test("a receipt that took a binary file's patch from abbreviated ids is stale: the PASS is not carried and nothing throws", async () => {
  for (const change of Object.values(CHANGES)) {
    const { f, at, current } = withImage(change);
    f.receipts.get(200).identity.patch = execFileSync("git", ["patch-id", "--stable"], {
      input: rendered(change, 9),
      encoding: "utf8",
      timeout: 150_000,
    }).split(" ")[0];
    // Seven characters are the form the ids are written in, so a deletion read
    // at that length is hashed as GitHub gave it.
    at.length = 7;
    assert.equal(await carry(f.t, current, latestPrior(f.t, current)), null);
  }
});

test("nothing is written when every comment was posted, when the only one missing was never to be posted, or when the head moved", () => {
  const landed = publisherLeft([onDocument, onImage]);
  landed.verify([onDocument, onImage, { ...onRange, confirmed: false }]);
  assert.deepEqual(landed.lines, ["Verified 2 inline comments against the captured head."]);
  assert.deepEqual(landed.writes, []);
  const moved = publisherLeft([]);
  assert.throws(
    () =>
      moved.verify([onImage], {
        ...moved.context,
        identity: { ...now.identity, patch: commit(9) },
      }),
    /review subject moved/,
  );
  assert.deepEqual([moved.lines, moved.writes], [[], []]);
});

test("a cleaning of the pinned action that cannot be used is refused by name, and nothing is written", async (t) => {
  const refused = (what: string) => ({
    message: new RegExp(
      `^the pinned action's cleaning \\(src/github/utils/sanitizer\\.ts\\).*${what}`,
    ),
  });
  await assert.rejects(actionCleaning(actionWith(t)), refused("did not load"));
  for (const [source, missing] of [
    [REDACT, "sanitizeContent"],
    [SANITIZE, "redactSecrets"],
  ] as const)
    await assert.rejects(actionCleaning(actionWith(t, source)), refused(`has no ${missing}`));
  for (const [source, name] of [
    [["export const sanitizeContent = () => undefined;", REDACT], "sanitizeContent"],
    [[SANITIZE, "export const redactSecrets = () => 7;"], "redactSecrets"],
  ] as const) {
    const clean = await actionCleaning(actionWith(t, ...source));
    const p = publisherLeft([], undefined, clean);
    assert.throws(() => p.verify([onImage]), refused(`${name} returned no text`));
    assert.deepEqual([p.writes, p.lines], [[], []]);
  }
});

test("a buffered comment's file name is cleaned before the publisher reads it, and its body is left as it arrived", () => {
  const head = now.identity.head.sha;
  const read = (...rows: Record<string, unknown>[]) =>
    buffered(`${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, head, (text) =>
      text.replaceAll("~", ""),
    );
  const body = "🟡 as~ it arrived";
  assert.deepEqual(
    read(
      { ...onRange, body },
      { ...onImage, path: "e2e/sh~ot.png", body, commit_id: head, confirmed: false },
    ),
    [
      { ...onRange, body, commit_id: head },
      { ...onImage, body, commit_id: head, confirmed: false },
    ],
  );
  assert.deepEqual(read(), []);
  assert.throws(() => read(onDocument, { ...onImage, commit_id: commit(9) }), {
    message: "inline comment targets another head",
  });
  for (const path of [undefined, 7, [onImage.path]])
    assert.throws(() => read(onDocument, { ...onImage, path }), {
      message: "unreadable inline comment",
    });
});
