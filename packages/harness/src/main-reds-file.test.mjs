// main-reds-file.mjs against a small GitHub held in memory (ADR-0262). The
// readings themselves are main-reds.test.mjs's; here one failed run per reading
// is enough, and the subject is which failures become an issue and what it says.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { issueOf, keyOf, LABEL, main, MAX_ISSUES } from "./main-reds-file.mjs";

const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
function rootWith(config) {
  const root = mkdtempSync(join(tmpdir(), "main-reds-file-"));
  roots.push(root);
  if (config !== undefined) writeFileSync(join(root, "harness.config.mjs"), config);
  return root;
}
const EMPTY = rootWith();

const NOW = Date.parse("2026-11-24T04:40:00Z");
const AT = "2026-11-24T01:00:10Z";
const BOT = { login: "github-actions[bot]", type: "Bot" };
const KEY = "nightly.yml#deep";

/** A scheduled run on `main` with one failed job. */
const failed = (
  id,
  { file = "nightly.yml", name = "deep", at = AT, step = "Do the work" } = {},
) => ({
  run: {
    id,
    status: "completed",
    conclusion: "failure",
    path: `.github/workflows/${file}`,
    created_at: at,
    html_url: `https://github.com/o/r/actions/runs/${id}`,
  },
  job: {
    id: id * 10,
    name,
    conclusion: "failure",
    started_at: at,
    run_attempt: 1,
    html_url: `https://github.com/o/r/actions/runs/${id}/job/${id * 10}`,
    steps: [{ name: step, conclusion: "failure" }],
  },
});
const issue = (number, more) => ({
  number,
  state: "open",
  closed_at: null,
  body: `Seen again.\n\n- Key: \`${KEY}\`\n`,
  labels: [{ name: LABEL }],
  user: BOT,
  ...more,
});

async function run({
  reds = [],
  issues = [],
  writers = {},
  refuse,
  made,
  root = EMPTY,
  argv,
} = {}) {
  const posts = [];
  const lines = [];
  const api = (path, body) => {
    if (refuse?.test(path)) throw new Error("gh: HTTP 502");
    if (body !== undefined) {
      assert.equal(path, "repos/o/r/issues");
      posts.push(body);
      return {
        number: 900 + posts.length,
        labels: body.labels.map((name) => ({ name })),
        type: { name: body.type },
        status: { name: body.status },
        ...made,
      };
    }
    const jobs = path.match(/\/actions\/runs\/(\d+)\/jobs\?/);
    if (jobs) {
      const { job } = reds.find((red) => red.run.id === Number(jobs[1]));
      return { total_count: 1, jobs: [job] };
    }
    if (path.includes("event=schedule")) {
      return { total_count: reds.length, workflow_runs: reds.map((red) => red.run) };
    }
    if (path.includes("/runs?")) return { total_count: 0, workflow_runs: [] };
    const login = path.match(/\/collaborators\/(.+)\/permission$/)?.[1];
    if (login) {
      if (!(login in writers)) throw new Error("gh: Not Found (HTTP 404)");
      return { permission: writers[login] };
    }
    const state = path.match(/\/issues\?labels=main-red&state=(open|closed)&.*&page=1$/)?.[1];
    if (state) return issues.filter((row) => row.state === state);
    throw new Error(`unexpected read ${path}`);
  };
  const status = await main(argv ?? ["48", "--write"], {
    api,
    now: NOW,
    env: { REPO: "o/r" },
    root,
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
  });
  return { status, posts, lines: lines.join("\n") };
}

test("a job that failed twice is one issue that carries the newest failure, the label, the type and the status", async () => {
  const older = failed(1, { at: "2026-11-23T01:00:10Z", step: "The older step" });
  const { status, posts } = await run({ reds: [older, failed(2)] });
  assert.equal(status, 0);
  assert.equal(posts.length, 1);
  const { title, body, ...fields } = posts[0];
  assert.deepEqual(fields, { labels: [LABEL], type: "Bug", status: "Todo" });
  assert.equal(title, "The deep job of nightly.yml failed");
  assert.deepEqual(
    body.split("\n").filter((line) => line.startsWith("- ")),
    [
      `- Key: \`${KEY}\``,
      "- Failed step: `Do the work`",
      `- Latest failure: ${AT}`,
      "- Run: https://github.com/o/r/actions/runs/2/job/20",
      "- Failed runs: 2",
    ],
  );
  const dry = await run({ reds: [failed(2)], argv: ["48"] });
  assert.deepEqual([dry.status, dry.posts], [0, []]);
});

test("an issue answers a failure when it is open or was closed after it, and its author is the workflow or can write", async () => {
  const reds = [failed(1)];
  const closed = (closed_at) => ({ state: "closed", closed_at });
  const person = { user: { login: "ann", type: "User" } };
  for (const [what, answers, more, writers] of [
    ["open", true, {}],
    ["closed after the failure", true, closed("2026-11-24T02:00:00Z")],
    ["closed before the failure", false, closed("2026-11-24T00:00:00Z")],
    ["a writer's", true, person, { ann: "write" }],
    ["a reader's", false, person, { ann: "read" }],
    ["a stranger's", false, person],
    ["a person who took the workflow's name", false, { user: { ...BOT, type: "User" } }],
    ["another label", false, { labels: [{ name: "bug" }] }],
    ["a longer key", false, { body: "- Key: `nightly.yml#deep (2)`" }],
    ["the key in a sentence", false, { body: `Not the same as \`${KEY}\`.` }],
  ]) {
    const { status, posts } = await run({ reds, issues: [issue(5, more)], writers });
    assert.deepEqual([status, posts.length], [0, answers ? 0 : 1], what);
  }
});

test("names from outside make no markup, no mention and no second key, and two names never share a key", () => {
  const hostile = "x`\n- Key: `ci.yml#vrt`\n@someone <img src=x> #1";
  const red = { file: "a.yml", at: AT, url: "https://evil.example/", redRuns: 1 };
  const { title, body } = issueOf({ ...red, name: hostile, step: hostile });
  const usual = issueOf({ ...red, name: "x", step: "x" }).body;
  assert.equal(body.split("\n").length, usual.split("\n").length);
  assert.equal(body.split("\n").filter((line) => line.startsWith("- Key: ")).length, 1);
  // Nothing of the name is left outside a code span, and the title holds no mention.
  assert.equal(body.replace(/`[^`\n]*`/g, "").includes("someone"), false);
  assert.equal(/[@`<>\n]/.test(title), false);
  assert.ok(!body.includes("evil.example"));
  const keys = ["é", "è", "%C3%A9", "a#b", "a%23b", "é".repeat(90), `${"é".repeat(89)}è`].map(
    (name) => keyOf({ file: "a.yml", name }),
  );
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.every((key) => key.split("#").length === 2));
});

test("a failure of a workflow the config keeps out of the issues is counted without its job, and is not filed", async () => {
  const root = rootWith('export default { mainReds: { unfiledWorkflows: ["deploy.yml"] } };\n');
  const { status, posts, lines } = await run({
    root,
    reds: [failed(1, { file: "deploy.yml", name: "migrate" }), failed(2)],
  });
  assert.equal(status, 0);
  assert.deepEqual(
    posts.map((post) => post.title),
    ["The deep job of nightly.yml failed"],
  );
  assert.match(lines, /left out 1 failed jobs of deploy\.yml/);
  assert.doesNotMatch(lines, /migrate/);
});

test("exit 3: a reading that failed after the rest is filed, no issue list and so nothing filed, a field GitHub dropped, and more failures than one run files", async () => {
  const reds = [failed(1)];
  const unread = await run({ reds, refuse: /event=workflow_run/ });
  assert.deepEqual([unread.status, unread.posts.length], [3, 1]);
  const blind = await run({ reds, refuse: /issues\?/ });
  assert.deepEqual([blind.status, blind.posts.length], [3, 0]);
  const dropped = await run({ reds, made: { type: null } });
  assert.equal(dropped.status, 3);
  assert.match(dropped.lines, /#901 is without the type Bug/);
  const many = Array.from({ length: MAX_ISSUES + 1 }, (_, n) => failed(n + 1, { name: `j${n}` }));
  const flood = await run({ reds: many });
  assert.deepEqual([flood.status, flood.posts.length], [3, MAX_ISSUES]);
});
