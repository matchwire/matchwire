// The merge hold's two answers, from the events GitHub sends (ADR-0007, ADR-0004).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isMergeHoldJob, MERGE_HOLD_JOBS, STATUS_OUTPUT } from "./approval-convention.mjs";
import {
  approval,
  hold,
  main,
  publishApproval,
  RELEASE_LOGIN,
  RENOVATE_LOGIN,
} from "./merge-hold.mjs";

const REPO = "example/repo";
const HEAD = "a".repeat(40);
const PERSON = { login: "maintainer", type: "User" };
const RENOVATE = { login: RENOVATE_LOGIN, type: "Bot" };
const SIGNED = { verification: { verified: true } };
const WEB_FLOW = { login: "web-flow", type: "User" };
const renovateCommit = { author: RENOVATE, committer: WEB_FLOW, commit: SIGNED };

// The pull request and its commits as the API answers now; every read is
// recorded. The transport only reads: a `status` that throws stands for the
// write the tool no longer makes, because the review approval App is the
// status's one writer (ADR-0004).
function github({ labels = [], head = HEAD, commits = [renovateCommit], auto_merge = null } = {}) {
  const calls = [];
  const t = {
    api: (path) => {
      calls.push(path);
      if (path === `repos/${REPO}/pulls/7`)
        return { number: 7, labels, head: { sha: head }, auto_merge };
      if (path === `repos/${REPO}/pulls/7/commits?per_page=100`) return commits;
      throw new Error(`unexpected read ${path}`);
    },
    status: () => {
      throw new Error("the merge hold wrote a status");
    },
  };
  return { t, calls };
}
// The statuses `publishApproval` hands on as the step's output, read back from
// a private output file, and the line it logs.
function decide(t, e, run = 99) {
  const dir = mkdtempSync(join(tmpdir(), "merge-hold-test-"));
  try {
    const output = join(dir, "output");
    const line = publishApproval(t, REPO, e, run, output);
    const lines = existsSync(output)
      ? readFileSync(output, "utf8").split("\n").filter(Boolean)
      : [];
    assert(lines.every((l) => l.startsWith(`${STATUS_OUTPUT}=`)));
    return { line, statuses: lines.map((l) => JSON.parse(l.slice(STATUS_OUTPUT.length + 1))) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const event = ({ action = "synchronize", user = RENOVATE, sender = RENOVATE, ...rest } = {}) => ({
  action,
  sender,
  pull_request: { number: 7, user, head: { sha: HEAD } },
  ...rest,
});

test("each hold label turns the check red, whatever its case, and no other label does", () => {
  for (const name of ["do-not-merge", "hold", "wip", "DO-NOT-MERGE", "Hold"]) {
    const { t } = github({ labels: [{ name: "dependencies" }, { name }] });
    assert.deepEqual(hold(t, REPO, 7), {
      held: true,
      line: `#7 carries the hold label "${name}"; remove it to merge`,
    });
  }
  for (const labels of [
    [],
    [{ name: "claude-approved" }, { name: "holding" }, { name: "wip-1" }],
  ]) {
    const { t } = github({ labels });
    assert.equal(hold(t, REPO, 7).held, false, JSON.stringify(labels));
  }
});

test("the hold reads the labels the pull request carries now, not the event's", () => {
  const { t, calls } = github({ labels: [{ name: "do-not-merge" }] });
  assert.equal(hold(t, REPO, 7).held, true);
  assert.deepEqual(calls, [`repos/${REPO}/pulls/7`]);
});

test("a Renovate update gets no green while an auto-merge Renovate did not turn on is on", () => {
  for (const action of ["opened", "synchronize"]) {
    for (const auto_merge of [{ enabled_by: PERSON }, {}, undefined]) {
      const { t } = github();
      const read = t.api;
      t.api = (path) => (path.endsWith("/pulls/7") ? { ...read(path), auto_merge } : read(path));
      const { line, statuses } = decide(t, event({ action }));
      assert.match(line, /^no claude-approved status/);
      assert.deepEqual(statuses, [], JSON.stringify(auto_merge));
    }
    const own = github({ auto_merge: { enabled_by: RENOVATE } });
    assert.equal(decide(own.t, event({ action })).statuses[0]?.state, "success");
    assert.deepEqual(
      own.calls,
      [`repos/${REPO}/pulls/7/commits?per_page=100`, `repos/${REPO}/pulls/7`],
      "one read of the pull request, after its commits",
    );
  }
});

test("a base change voids the approval: the head's status turns red", () => {
  const { t } = github();
  const edited = event({
    action: "edited",
    user: PERSON,
    sender: PERSON,
    changes: { base: { ref: { from: "feature/a" } } },
  });
  const { line, statuses } = decide(t, edited);
  assert.equal(
    line,
    "claude-approved failure on " +
      `${HEAD}: Base changed: a Claude review on the new base is required`,
  );
  assert.deepEqual(statuses, [
    {
      sha: HEAD,
      state: "failure",
      context: "claude-approved",
      description: "Base changed: a Claude review on the new base is required",
      target_url: `https://github.com/${REPO}/actions/runs/99`,
    },
  ]);
});

test("an edit that leaves the base alone, and every other event of a person's pull request, writes nothing", () => {
  for (const e of [
    event({ action: "edited", user: PERSON, sender: PERSON, changes: { body: { from: "x" } } }),
    event({ action: "opened", user: PERSON, sender: PERSON }),
    event({ action: "labeled", user: PERSON, sender: PERSON }),
  ]) {
    const { t } = github({ commits: [{ author: PERSON, commit: SIGNED }] });
    assert.equal(approval(t, REPO, e), null, e.action);
    assert.deepEqual(decide(t, e).statuses, []);
  }
});

test("a Renovate update only Renovate wrote is approved on its head", () => {
  for (const action of ["opened", "synchronize"]) {
    const { t } = github({ commits: [renovateCommit, renovateCommit] });
    assert.deepEqual(
      decide(t, event({ action })).statuses.map(({ sha, state, context, description }) => ({
        sha,
        state,
        context,
        description,
      })),
      [
        {
          sha: HEAD,
          state: "success",
          context: "claude-approved",
          description: "Renovate update: not subject to Claude review",
        },
      ],
      action,
    );
  }
  // Renovate's own retarget of a head only Renovate wrote withdraws nothing
  // (no review ever judged it) and approves nothing either: only a head
  // Renovate pushed is approved.
  const retarget = event({ action: "edited", changes: { base: {} } });
  assert.equal(approval(github().t, REPO, retarget), null);
  // A head a person added to may carry a review, so its retarget turns it red.
  const joined = github({
    commits: [renovateCommit, { author: PERSON, committer: WEB_FLOW, commit: SIGNED }],
  });
  assert.equal(approval(joined.t, REPO, retarget).state, "failure");
  // A person retargeting a Renovate pull request still turns it red.
  assert.equal(
    approval(github().t, REPO, event({ action: "edited", sender: PERSON, changes: { base: {} } }))
      .state,
    "failure",
  );
});

test("a Renovate pull request is not approved once anyone else is in it", () => {
  const cases = {
    "a person's commit": { commits: [renovateCommit, { author: PERSON, commit: SIGNED }] },
    "a commit linked to no account": { commits: [{ author: null, commit: SIGNED }] },
    // An author email claims the login; only GitHub's signature says Renovate made it.
    "an unsigned commit authored as Renovate": {
      commits: [
        renovateCommit,
        { author: RENOVATE, committer: WEB_FLOW, commit: { verification: { verified: false } } },
      ],
    },
    // A person's own signature verifies too: what GitHub did not commit is not Renovate's.
    "a commit authored as Renovate and committed by a person": {
      commits: [renovateCommit, { author: RENOVATE, committer: PERSON, commit: SIGNED }],
    },
    "a full page of commits": {
      commits: Array.from({ length: 100 }, () => renovateCommit),
    },
    "no commits read": { commits: [] },
    "a head that moved after the event": { head: "b".repeat(40) },
  };
  for (const [name, answer] of Object.entries(cases)) {
    const { t } = github(answer);
    assert.equal(approval(t, REPO, event()), null, name);
  }
  // A person who pushes, or labels, is the sender; a person's pull request is
  // not Renovate's; and Renovate's own later events approve no head it did not push.
  for (const e of [
    event({ sender: PERSON }),
    event({ user: PERSON }),
    event({ action: "edited" }),
    event({ action: "labeled" }),
    event({ action: "reopened" }),
  ]) {
    const { t, calls } = github();
    assert.equal(approval(t, REPO, e), null);
    assert.deepEqual(calls, [], "decided before any read");
  }
});

// A release pull request as the release App opens it, in the shape GitHub
// answers with: one comparison of the default branch with the event's head, and
// the pull request read after it.
const RELEASE_APP = { login: RELEASE_LOGIN, type: "Bot" };
const releaseCommit = { author: RELEASE_APP, committer: WEB_FLOW, commit: SIGNED };
const file = (filename, lines) => ({
  filename,
  status: "modified",
  additions: lines.filter((line) => line.startsWith("+")).length,
  deletions: lines.filter((line) => line.startsWith("-")).length,
  patch: ["@@ -1,3 +1,3 @@", ...lines].join("\n"),
});
const manifest = file(".release-please-manifest.json", [
  " {",
  '-  ".": "1.9.0"',
  '+  ".": "1.10.0"',
  " }",
  "\\ No newline at end of file",
]);
const changelog = file("CHANGELOG.md", [" # Changelog", " ", "+## 1.10.0", "+", "+* a fix"]);
const root = file("package.json", [
  '   "private": true,',
  '-  "version": "1.9.0",',
  '+  "version": "1.10.0",',
]);
const image = (from, to) => [
  `-    image: a:\${TAG:-v${from}} # x-release-please-version`,
  `+    image: a:\${TAG:-v${to}} # x-release-please-version`,
];
const compose = file("docker/compose.yaml", [
  ...image("1.9.0", "1.10.0"),
  "     build:",
  ...image("1.9.0", "1.10.0"),
]);
const RELEASE_FILES = [manifest, changelog, root, compose];
function release({
  commits = [releaseCommit],
  total_commits = commits.length,
  files = RELEASE_FILES,
  head = HEAD,
  base = "main",
} = {}) {
  const calls = [];
  const api = (path) => {
    calls.push(path);
    if (path === `repos/${REPO}/compare/main...${HEAD}?per_page=100`)
      return { commits, total_commits, files };
    if (path === `repos/${REPO}/pulls/7`)
      return { number: 7, head: { sha: head }, base: { ref: base } };
    throw new Error(`unexpected read ${path}`);
  };
  return { t: { api }, calls };
}
const releaseEvent = ({ base = "main", ...rest } = {}) => {
  const e = event({ user: RELEASE_APP, sender: RELEASE_APP, ...rest });
  e.pull_request.base = { ref: base };
  return { ...e, repository: { default_branch: "main" } };
};

test("a release that only the release App wrote and that moves only the version is approved on its head", () => {
  for (const action of ["opened", "synchronize"]) {
    const { t, calls } = release();
    const { statuses } = decide(t, releaseEvent({ action }));
    assert.deepEqual(statuses, [
      {
        sha: HEAD,
        state: "success",
        context: "claude-approved",
        description: "Release: the App moved only the version",
        target_url: `https://github.com/${REPO}/actions/runs/99`,
      },
    ]);
    assert.equal(calls.at(-1), `repos/${REPO}/pulls/7`, "the head is read last");
  }
  // A patch and a major release, beside the minor one above.
  for (const to of ["1.9.1", "2.0.0"]) {
    const files = [file(manifest.filename, ['-  ".": "1.9.0"', `+  ".": "${to}"`]), changelog];
    assert.equal(decide(release({ files }).t, releaseEvent()).statuses[0]?.state, "success", to);
  }
});

test("the release App's pull request that is not a plain release ends red with the condition and no status", () => {
  const withFile = (extra) => ({ files: [...RELEASE_FILES, extra] });
  const identity = /not every commit is the release App's own/;
  const base = /its base is not the default branch/;
  const version = /changes more than the project's version/;
  const patch = /is absent or cut short/;
  const move = /does not move one version to the next/;
  const list = /list of files is empty, full or unreadable/;
  const cases = {
    "a person's commit beside the App's": [
      { commits: [releaseCommit, { author: PERSON, committer: WEB_FLOW, commit: SIGNED }] },
      identity,
    ],
    "an unsigned commit": [
      { commits: [{ ...releaseCommit, commit: { verification: { verified: false } } }] },
      identity,
    ],
    "another committer": [{ commits: [{ ...releaseCommit, committer: PERSON }] }, identity],
    "no commits": [{ commits: [] }, identity],
    "a full page of commits": [
      { commits: Array.from({ length: 100 }, () => releaseCommit) },
      identity,
    ],
    "more commits than were listed": [{ total_commits: 2 }, identity],
    "another base when read again": [{ base: "feature/a" }, base],
    "a script beside the version": [
      {
        files: [
          manifest,
          file("package.json", [
            '-  "version": "1.9.0",',
            '-  "test": "a"',
            '+  "version": "1.10.0",',
            '+  "test": "b"',
          ]),
        ],
      },
      version,
    ],
    "a line added beside the version": [
      withFile(file("a.json", ['-  "version": "1.9.0"', '+  "version": "1.10.0",', '+  "a": 1'])),
      version,
    ],
    "a line only added": [withFile(file("a.txt", ["+a"])), version],
    "a dependency that shares the version": [
      withFile(file("b/package.json", ['-    "a": "1.9.0",', '+    "a": "1.10.0",'])),
      version,
    ],
    "a nested version that shares the digits": [
      withFile(file("b.json", ['-      "version": "1.9.0"', '+      "version": "1.10.0"'])),
      version,
    ],
    "a marked line that changes more": [
      withFile(
        file("c.yaml", [
          "-a: 1.9.0 # x-release-please-version",
          "+b: 1.10.0 # x-release-please-version",
        ]),
      ),
      version,
    ],
    "a marked line moved to a third version": [
      withFile(file("c.yaml", image("1.9.0", "1.11.0"))),
      version,
    ],
    "a marked line moved past its neighbour": [
      withFile(
        file("c.yaml", [
          "-a: 1.9.0 # x-release-please-version",
          " b:",
          "+a: 1.10.0 # x-release-please-version",
        ]),
      ),
      version,
    ],
    "a changelog in another directory": [withFile(file("a/CHANGELOG.md", ["+## 1.10.0"])), version],
    "an added file": [
      withFile({ ...changelog, filename: "a.md", status: "added" }),
      /a\.md is not/,
    ],
    "a removed file": [withFile({ ...root, status: "removed" }), /not a plain modification/],
    "a renamed file": [withFile({ ...root, status: "renamed" }), /not a plain modification/],
    "a changelog that loses lines": [
      { files: [manifest, file("CHANGELOG.md", ["-* an old fix", "+* a fix"])] },
      /CHANGELOG\.md loses lines/,
    ],
    "an absent patch": [{ files: [manifest, { ...root, patch: undefined }] }, patch],
    "a patch cut short": [{ files: [manifest, { ...changelog, additions: 4 }] }, patch],
    "a patch with fewer removals than counted": [
      { files: [manifest, { ...root, deletions: 2 }] },
      patch,
    ],
    "no manifest": [{ files: [root] }, move],
    "a manifest that moves no version": [
      { files: [file(manifest.filename, ['-  ".": "1.9.0"', '+  ".": "1.9.0",'])] },
      move,
    ],
    "a manifest that skips a version": [
      { files: [file(manifest.filename, ['-  ".": "1.9.0"', '+  ".": "1.11.0"'])] },
      move,
    ],
    "a manifest that goes back": [
      { files: [file(manifest.filename, ['-  ".": "1.9.0"', '+  ".": "1.8.0"'])] },
      move,
    ],
    "a manifest with a version of another shape": [
      { files: [file(manifest.filename, ['-  ".": "1.9.0"', '+  ".": "1.10.0-a"'])] },
      move,
    ],
    "a manifest that moves two": [
      {
        files: [
          file(manifest.filename, [
            '-  ".": "1.9.0",',
            '+  ".": "1.10.0",',
            " ",
            '-  "a": "1.9.0"',
            '+  "a": "1.10.0"',
          ]),
        ],
      },
      move,
    ],
    "no files": [{ files: [] }, list],
    "a full page of files": [{ files: Array.from({ length: 300 }, () => manifest) }, list],
    "a file name that is a log command": [
      withFile({ ...changelog, filename: "a\n::error::b", status: "added" }),
      /: a file with an unusual name is not/,
    ],
  };
  for (const [name, [answer, reason]] of Object.entries(cases))
    assert.throws(() => decide(release(answer).t, releaseEvent()), reason, name);
  const { t, calls } = release();
  assert.throws(() => decide(t, releaseEvent({ base: "feature/a" })), base);
  assert.deepEqual(calls, [], "refused before any read");
});

test("a release head that moved, and any pull request or event that is not the release App's own, is not approved", () => {
  const moved = release({ head: "b".repeat(40) });
  assert.deepEqual(decide(moved.t, releaseEvent()).statuses, []);
  for (const e of [
    releaseEvent({ user: PERSON, sender: PERSON }),
    releaseEvent({ user: PERSON }),
    releaseEvent({ sender: PERSON }),
    releaseEvent({ user: RENOVATE }),
    releaseEvent({ action: "labeled" }),
    releaseEvent({ action: "reopened" }),
    releaseEvent({ action: "edited", changes: { title: {} } }),
  ]) {
    // A branch may carry any name, the release branch's included.
    e.pull_request.head.ref = "release-please--branches--main--components--matchwire";
    const { t, calls } = release();
    assert.deepEqual(decide(t, e).statuses, []);
    assert.deepEqual(calls, [], "decided before any read");
  }
  // A base change turns the head red, whoever makes it.
  for (const sender of [PERSON, RELEASE_APP]) {
    const e = releaseEvent({ action: "edited", sender, changes: { base: {} } });
    assert.equal(decide(release().t, e).statuses[0]?.state, "failure");
  }
});

test("the CLI: usage without its inputs, the check's exit status from the labels", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "merge-hold-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "event.json");
  writeFileSync(path, JSON.stringify(event({ action: "labeled", user: PERSON, sender: PERSON })));
  const env = { GITHUB_EVENT_PATH: path, GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: "99" };
  const quiet = (fn) => {
    const { log, error } = console;
    console.log = console.error = () => {};
    try {
      return fn();
    } finally {
      Object.assign(console, { log, error });
    }
  };
  assert.equal(
    quiet(() => main([], env, github().t)),
    2,
  );
  assert.equal(
    quiet(() => main(["hold"], {}, github().t)),
    2,
  );
  assert.equal(
    quiet(() => main(["hold"], env, github({ labels: [{ name: "wip" }] }).t)),
    1,
  );
  assert.equal(
    quiet(() => main(["hold"], env, github().t)),
    0,
  );
  assert.equal(
    quiet(() => main(["approval"], env, github().t)),
    0,
  );
});

test("the CLI hands on the status it decided as the step's output, writes none, and hands on nothing for an event that decides none", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "merge-hold-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (name, e) => {
    const path = join(dir, `${name}.json`);
    writeFileSync(path, JSON.stringify(e));
    const output = join(dir, `${name}.output`);
    const env = {
      GITHUB_EVENT_PATH: path,
      GITHUB_REPOSITORY: REPO,
      GITHUB_RUN_ID: "99",
      GITHUB_OUTPUT: output,
    };
    const { log } = console;
    console.log = () => {};
    try {
      assert.equal(main(["approval"], env, github().t), 0);
    } finally {
      console.log = log;
    }
    return output;
  };
  const base = run(
    "base",
    event({ action: "edited", user: PERSON, sender: PERSON, changes: { base: {} } }),
  );
  const lines = readFileSync(base, "utf8").split("\n").filter(Boolean);
  assert.deepEqual(
    lines.map((line) => JSON.parse(line.slice(`${STATUS_OUTPUT}=`.length))),
    [
      {
        sha: HEAD,
        state: "failure",
        context: "claude-approved",
        description: "Base changed: a Claude review on the new base is required",
        target_url: `https://github.com/${REPO}/actions/runs/99`,
      },
    ],
  );
  assert(lines.every((line) => line.startsWith(`${STATUS_OUTPUT}=`)));
  run("none", event({ action: "labeled", user: PERSON, sender: PERSON }));
  assert.deepEqual(readdirSync(dir).sort(), ["base.json", "base.output", "none.json"]);
});

test("the merge-hold jobs every reader sets aside are the workflow's jobs, by name", () => {
  const workflow = fileURLToPath(
    new URL("../../../.github/workflows/merge-hold.yml", import.meta.url),
  );
  const text = readFileSync(workflow, "utf8");
  const jobs = text.slice(text.indexOf("\njobs:\n"));
  const keys = [...jobs.matchAll(/^ {2}([a-z][a-z-]*):$/gm)].map((match) => match[1]);
  assert.deepEqual(keys.sort(), [...MERGE_HOLD_JOBS].sort());
  // As a caller of the reusable workflow names the row, and no wider.
  assert.equal(isMergeHoldJob("merge-hold / do-not-merge"), true);
  assert.equal(isMergeHoldJob("do-not-merge-yet"), false);
  assert.equal(isMergeHoldJob("xdo-not-merge"), false);
  assert.equal(isMergeHoldJob("a/do-not-merge"), false);
  assert.equal(isMergeHoldJob("x do-not-merge"), false);
  assert.equal(isMergeHoldJob("a/ do-not-merge"), false);
  assert.equal(isMergeHoldJob("merge-hold / do-not-merge-yet"), false);
  assert.equal(isMergeHoldJob("lint"), false);
});
