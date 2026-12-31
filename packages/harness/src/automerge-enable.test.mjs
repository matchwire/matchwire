// When GitHub's auto-merge is turned on, when it is turned off, and when the
// App's approval may follow (ADR-0007, ADR-0209).
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { READER_PATCH_TRAILER } from "./approval-convention.mjs";
import { enable, ghTransport, main } from "./automerge-enable.mjs";

const REPO = "example/repo";
const HEAD = "a".repeat(40);
const ON = { merge_method: "squash" };
const OTHER_BASE = { ref: "feature/a", repo: { default_branch: "main" } };
const CLEAN = [{ commit: { message: "fix: one" } }];
const PATCHED = [...CLEAN, { commit: { message: `fix: two\n\n${READER_PATCH_TRAILER} run 1` } }];
const ENABLE = `pr merge 7 -R ${REPO} --auto --squash --match-head-commit ${HEAD}`;
const DISABLE = `pr merge 7 -R ${REPO} --disable-auto`;

// GitHub as it answers now. `log` holds the writes and the moment the approval
// is allowed, in order. An Error in place of an answer is a read that fails.
function github({
  pull = {},
  commits = CLEAN,
  row = { number: 7 },
  rows = [row],
  reviewed = "main",
  ...refuses
} = {}) {
  const log = [];
  const now = {
    number: 7,
    state: "open",
    draft: false,
    auto_merge: null,
    head: { sha: HEAD, label: "example:topic" },
    base: { ref: "main", repo: { default_branch: "main" } },
    ...pull,
  };
  const answer = (value) => {
    if (value instanceof Error) throw value;
    return structuredClone(value);
  };
  const t = {
    api: (path) => {
      if (path === `repos/${REPO}/pulls/7`) return answer(refuses.pullRead ?? now);
      if (path.startsWith(`repos/${REPO}/pulls/7/commits?`)) return answer(commits);
      if (path.startsWith(`repos/${REPO}/pulls?state=open&head=example%3Atopic&`))
        return answer(rows);
      throw new Error(`unexpected read ${path}`);
    },
    gh: (args) => {
      const line = args.join(" ");
      log.push(line);
      if (line === DISABLE) {
        if (refuses.disable) throw refuses.disable;
        if (!refuses.staysOn) now.auto_merge = null;
      } else if (refuses.enable) throw refuses.enable;
    },
  };
  const run = () =>
    enable(
      t,
      REPO,
      7,
      { head: HEAD, base: reviewed },
      () => log.includes("allowed") || log.push("allowed"),
    );
  return { t, log, run };
}

test("an approved pull request gets auto-merge on the reviewed head, after the approval is allowed", () => {
  const { log, run } = github();
  assert.match(run(), /merges on a{40}/);
  assert.deepEqual(log, ["allowed", ENABLE]);
});

test("a hold label does not keep auto-merge off: the required check holds the merge", () => {
  const { log, run } = github({ pull: { labels: [{ name: "do-not-merge" }] } });
  run();
  assert.deepEqual(log, ["allowed", ENABLE]);
});

test("a pull request auto-merge is not for is left alone, and its approval still follows", () => {
  const cases = {
    closed: [{ pull: { state: "closed" } }, /is closed/],
    draft: [{ pull: { draft: true } }, /is a draft/],
    "no draft field": [{ pull: { draft: undefined } }, /is a draft/],
    "another base": [
      { pull: { base: OTHER_BASE }, reviewed: "feature/a" },
      /targets feature\/a, not the default branch/,
    ],
    "no default branch": [{ pull: { base: { ref: "main", repo: {} } } }, /targets main/],
    "another head": [{ pull: { head: { sha: "b".repeat(40), label: "example:topic" } } }, /moved/],
    stacked: [
      { row: { number: 7, stack: { number: 3, position: 1, size: 2, base: { ref: "main" } } } },
      /layer of stack 3/,
    ],
    "reader patch": [{ commits: PATCHED }, /update reader's patch/],
    "already on": [{ pull: { auto_merge: ON } }, /already has auto-merge on/],
  };
  for (const [name, [state, line]] of Object.entries(cases)) {
    const { log, run } = github(state);
    assert.match(run(), line, name);
    assert.deepEqual(log, ["allowed"], name);
  }
});

test("an answer that cannot be read enables nothing", () => {
  const failed = new Error("HTTP 502");
  const cases = {
    "pull read fails": [{ pullRead: failed }, /502/, []],
    "pull without a head": [{ pullRead: { number: 7, auto_merge: null } }, /unreadable/, []],
    "pull without auto_merge": [{ pull: { auto_merge: undefined } }, /unreadable/, []],
    "commits read fails": [{ commits: failed }, /commits are unreadable/, ["allowed"]],
    "full page of commits": [
      { commits: Array(100).fill(CLEAN[0]) },
      /commits are unreadable/,
      ["allowed"],
    ],
    "membership read fails": [{ rows: failed }, /502/, ["allowed"]],
    "membership without the row": [{ rows: [] }, /no row/, ["allowed"]],
    "no head label": [{ pull: { head: { sha: HEAD } } }, /list unreadable/, ["allowed"]],
  };
  for (const [name, [state, error, expected]] of Object.entries(cases)) {
    const { log, run } = github(state);
    assert.throws(run, error, name);
    assert.deepEqual(log, expected, name);
  }
});

test("an earlier auto-merge is off before a reader's patch can be approved", () => {
  const { log, run } = github({ pull: { auto_merge: ON }, commits: PATCHED });
  assert.match(run(), /not enabled/);
  assert.deepEqual(log, [DISABLE, "allowed"]);
});

test("an earlier auto-merge is off before commits nobody could read are approved", () => {
  for (const commits of [new Error("HTTP 502"), Array(100).fill(CLEAN[0])]) {
    const { log, run } = github({ pull: { auto_merge: ON }, commits });
    assert.throws(run, /commits are unreadable/);
    assert.deepEqual(log, [DISABLE, "allowed"]);
  }
});

test("an auto-merge that did not go off withholds the approval", () => {
  const cases = { disable: new Error("HTTP 403"), staysOn: true };
  for (const [name, value] of Object.entries(cases)) {
    const { log, run } = github({ pull: { auto_merge: ON }, commits: PATCHED, [name]: value });
    assert.throws(run, name === "staysOn" ? /still has auto-merge on/ : /403/);
    assert.deepEqual(log, [DISABLE], name);
  }
});

test("an earlier auto-merge is off before a pull request off the default branch is approved", () => {
  const { log, run } = github({
    pull: { auto_merge: ON, base: OTHER_BASE },
    reviewed: "feature/a",
  });
  assert.match(run(), /not the default branch/);
  assert.deepEqual(log, [DISABLE, "allowed"]);
});

test("an approval taken on another base is withheld, auto-merge on or off", () => {
  for (const auto_merge of [null, ON])
    for (const state of [
      { reviewed: "feature/a" },
      { pull: { base: OTHER_BASE } },
      { pull: { base: undefined } },
    ]) {
      const { log, run } = github({ ...state, pull: { auto_merge, ...state.pull } });
      assert.match(run(), /rerun the review run/);
      assert.deepEqual(log, []);
    }
});

test("a head that moved under an earlier auto-merge is not approved: these commits are not its own", () => {
  const { log, run } = github({
    pull: { auto_merge: ON, head: { sha: "b".repeat(40), label: "example:topic" } },
  });
  assert.match(run(), /moved/);
  assert.deepEqual(log, []);
});

test("a refused enable is an error, after the approval was allowed", () => {
  const { log, run } = github({ enable: new Error("Auto merge is not allowed") });
  assert.throws(run, /not allowed/);
  assert.deepEqual(log, ["allowed", ENABLE]);
});

test("the command writes the approval once and refuses a malformed call", () => {
  const dir = mkdtempSync(join(tmpdir(), "mw-automerge-enable-"));
  try {
    const output = join(dir, "output");
    writeFileSync(output, "");
    const { t, log } = github();
    const env = { GITHUB_REPOSITORY: REPO, GITHUB_OUTPUT: output, GATE_TOKEN: "read" };
    assert.equal(main(["7", HEAD, "main"], env, t), 0);
    assert.deepEqual(log, [ENABLE]);
    assert.equal(readFileSync(output, "utf8"), "approval=allowed\n");
    writeFileSync(output, "");
    assert.equal(main(["7", HEAD, "feature/a"], env, t), 0);
    assert.deepEqual(log, [ENABLE]);
    assert.equal(readFileSync(output, "utf8"), "");
    for (const argv of [
      [],
      ["7"],
      ["7", HEAD],
      ["7", "main", "main"],
      ["0", HEAD, "main"],
      ["7x", HEAD, "main"],
    ])
      assert.equal(main(argv, env, t), 2, argv.join(" "));
    for (const name of ["GITHUB_REPOSITORY", "GATE_TOKEN"])
      assert.equal(main(["7", HEAD, "main"], { ...env, [name]: "" }, t), 2, name);
    assert.deepEqual(log, [ENABLE]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a read runs on the workflow's token and is tried three times; a write runs once on the merge token", () => {
  const dir = mkdtempSync(join(tmpdir(), "mw-automerge-enable-gh-"));
  try {
    const calls = join(dir, "calls");
    const gh = join(dir, "gh");
    // Fails until the third call.
    writeFileSync(
      gh,
      `#!/bin/sh\necho "$GH_TOKEN $*" >> "${calls}"\n[ "$(wc -l < "${calls}")" -ge 3 ] && echo '{"ok":true}'\n`,
    );
    chmodSync(gh, 0o755);
    const t = ghTransport(
      { PATH: `${dir}:${process.env.PATH}`, GH_TOKEN: "merge", GATE_TOKEN: "read" },
      1,
    );
    const lines = () => readFileSync(calls, "utf8").trim().split("\n");
    assert.deepEqual(t.api("some/path"), { ok: true });
    assert.deepEqual(lines(), Array(3).fill("read api some/path"));
    writeFileSync(calls, "");
    assert.throws(() => t.gh(["pr", "merge"]));
    assert.deepEqual(lines(), ["merge pr merge"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
