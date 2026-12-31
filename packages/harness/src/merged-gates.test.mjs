// Acceptance tests for merged-gates.mjs.
//
// The fixture is the failure itself, not a metaphor for it: two branches whose
// texts merge without a single conflict marker, each green on its own base, and
// red the moment both merge — one adds a member to a set, the other publishes a
// count of that set, and the two edits never touch the same line.
//
// And it is a REAL pnpm workspace, not a directory shaped like one: package
// `a` imports package `b` through `workspace:*`, the lockfile is written by
// pnpm, and the merged tree gets its `node_modules` from pnpm. The questions
// this file asks — does a package script start in the merged tree, does the
// import resolve to the MERGED `b` rather than the invoking checkout's — have
// no answer on a fixture that pnpm never touched.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { repoRoot } from "./repo-root.mjs";
import {
  ConflictError,
  EXIT,
  OUTCOME,
  PREPARE,
  PreconditionError,
  dematerialize,
  exitFor,
  exitForOutcomes,
  gateEnv,
  installSafetyNet,
  invokingRootFrom,
  materialize,
  mergedCommit,
  parseArgs,
  runPairs,
} from "./merged-gates.mjs";

const SCRIPT = fileURLToPath(new URL("./merged-gates.mjs", import.meta.url));

/**
 * The repository's own pnpm pin, copied into every fixture manifest: the
 * standalone pnpm launcher reads `packageManager` and would fetch a different
 * version for a fixture that named one — which is both a network call and a
 * different pnpm than the one whose refusals this file pins.
 */
const { packageManager: PNPM_PIN } = JSON.parse(
  readFileSync(join(repoRoot(), "package.json"), "utf8"),
);

/** `assert.throws` returns undefined, so capture the error to inspect it. */
const thrown = (fn) => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return null;
};

const temps = [];
const temp = (prefix) => {
  const path = mkdtempSync(join(tmpdir(), prefix));
  temps.push(path);
  return path;
};
process.on("exit", () => {
  for (const path of temps) rmSync(path, { recursive: true, force: true });
});

/** A parent this run owns, so a teardown audit reads an absolute `[]`. */
const runRoot = () => temp("merged-gates-run-");

/**
 * The gate every fixture repository carries, in its `node <file>` form: the
 * published count must equal the set it counts.
 *
 * Written with the `argv[1] === import.meta.url` guard the scripts lane uses
 * everywhere, because that guard is what an uncanonical tree path defeats — it
 * would then exit 0 having asserted nothing, which is the shape of a false
 * green rather than of a crash. The marker below is how a test tells "the gate
 * passed" apart from "the gate never ran".
 */
const MARKER = "GATE-RAN";
const GATE = `import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
export const verdict = (root) => {
  const members = readdirSync(join(root, "packages/b/members")).length;
  const published = Number(readFileSync(join(root, "packages/a/count.txt"), "utf8").trim());
  return { members, published, ok: members === published };
};
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const { members, published, ok } = verdict(root);
  console.log("${MARKER} members=" + members + " published=" + published);
  if (!ok) { console.error("the published count is not the size of the set"); process.exitCode = 1; }
}
`;

/**
 * The same gate as a package script: `a` reaches the set through its workspace
 * dependency on `b`, so the member count it prints is the count of whichever
 * `b` the import RESOLVED to. That is the measurement a filesystem read cannot
 * make — a borrowed `node_modules` resolves `b` to the lender's checkout and
 * prints the lender's count with the merged tree's published value beside it.
 */
const A_CHECK = `import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { members } from "b";
const published = Number(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "count.txt"), "utf8").trim());
console.log("${MARKER} members=" + members.length + " published=" + published);
if (members.length !== published) { console.error("the published count is not the size of the set"); process.exitCode = 1; }
`;
const B_INDEX = `import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
export const members = readdirSync(join(dirname(fileURLToPath(import.meta.url)), "members"));
`;
const manifest = (body) => `${JSON.stringify(body, null, 2)}\n`;
const manifestA = (edge) =>
  manifest({
    name: "a",
    private: true,
    type: "module",
    scripts: { gate: "node check.mjs" },
    ...(edge ? { dependencies: { b: "workspace:*" } } : {}),
  });

const GATE_COMMAND = ["node", "gate/check.mjs"];
const PNPM_GATE = ["pnpm", "--filter", "a", "gate"];
/** The conflict row's next step, spelled as the tool must print it. */
const nextStep = (theirs, command) =>
  `next: once ${theirs} lands, rebase this branch onto origin/main and run the same gate in this worktree: ${command.join(" ")}`;
const PREPARED_LINE = new RegExp(`prepared: pnpm ${PREPARE.join(" ")} \\(\\d+\\.\\ds\\)`);

const git = (root, ...args) =>
  spawnSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" });

/** pnpm as the tool runs it — same env, so a test's refusal is the tool's. */
const pnpm = (cwd, ...args) =>
  spawnSync("pnpm", args, { cwd, encoding: "utf8", env: gateEnv(process.env) });

const write = (root, rel, body) => {
  mkdirSync(join(root, dirname(rel)), { recursive: true });
  writeFileSync(join(root, rel), body);
};

const commit = (root, message) => {
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "--no-verify", "-m", message);
};

function initMainRepo(root) {
  git(root, "init", "--quiet", "--initial-branch=main");
  git(root, "config", "user.email", "fixture@example.invalid");
  git(root, "config", "user.name", "fixture");
  git(root, "config", "commit.gpgsign", "false");
  commit(root, "main");
}

/** The workspace on `main`: two members, a published two, `a` wired to `b` or not. */
function writeWorkspace(root, { edge }) {
  write(
    root,
    "package.json",
    manifest({ name: "merged-gates-fixture", private: true, packageManager: PNPM_PIN }),
  );
  write(root, "pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write(root, ".gitignore", "node_modules\n");
  write(
    root,
    "packages/b/package.json",
    manifest({ name: "b", private: true, type: "module", exports: "./index.mjs" }),
  );
  write(root, "packages/b/index.mjs", B_INDEX);
  write(root, "packages/b/members/one.txt", "one\n");
  write(root, "packages/b/members/two.txt", "two\n");
  write(root, "packages/a/package.json", manifestA(edge));
  write(root, "packages/a/check.mjs", A_CHECK);
  write(root, "packages/a/count.txt", "2\n");
  write(root, "gate/check.mjs", GATE);
}

/**
 * A lockfile pnpm wrote for the workspace above, once per shape and reused: the
 * text depends on the manifests alone, and writing it costs a pnpm run.
 * `--offline` because the fixture has no external dependency to fetch — a
 * lockfile that needed the network would make the whole lane need it.
 */
const lockfiles = new Map();
function lockfileFor(edge) {
  if (!lockfiles.has(edge)) {
    const scratch = temp("merged-gates-lock-");
    writeWorkspace(scratch, { edge });
    const locked = pnpm(scratch, "install", "--lockfile-only", "--offline");
    assert.equal(locked.status, 0, `pnpm could not write the fixture lockfile: ${locked.stderr}`);
    lockfiles.set(edge, readFileSync(join(scratch, "pnpm-lock.yaml"), "utf8"));
  }
  return lockfiles.get(edge);
}

/**
 * A repository whose `main` is consistent, plus the two branches named.
 *
 * `packages/a/count.txt` is the only file both sides may touch, and whether
 * they write the SAME value there is exactly the difference between a clean
 * text merge and a conflict — the two outcomes this tool refuses to conflate.
 *
 * `edge` places the `a → b` dependency: on `main` (the default, lockfile in
 * step), added by `theirs` with a lockfile pnpm re-wrote (`"theirs"` — the two
 * lockfiles then differ byte for byte), or added by `theirs` with the lockfile
 * left behind (`"theirs-unlocked"` — a lockfile pnpm refuses as out of date).
 */
function fixtureRepo({
  theirsCount = "3",
  theirsMember = "four",
  lockfile = true,
  edge = "main",
} = {}) {
  const root = temp("merged-gates-repo-");
  const mainEdge = edge === "main";
  writeWorkspace(root, { edge: mainEdge });
  if (lockfile) write(root, "pnpm-lock.yaml", lockfileFor(mainEdge));
  initMainRepo(root);

  git(root, "checkout", "--quiet", "-b", "ours");
  write(root, "packages/b/members/three.txt", "three\n");
  write(root, "packages/a/count.txt", "3\n");
  commit(root, "ours registers a member and publishes the new size");

  git(root, "checkout", "--quiet", "main");
  git(root, "checkout", "--quiet", "-b", "theirs");
  if (theirsMember) write(root, `packages/b/members/${theirsMember}.txt`, `${theirsMember}\n`);
  write(root, "packages/a/count.txt", `${theirsCount}\n`);
  if (!mainEdge) {
    write(root, "packages/a/package.json", manifestA(true));
    if (edge === "theirs") write(root, "pnpm-lock.yaml", lockfileFor(true));
  }
  commit(root, "theirs registers a member and publishes the new size");

  git(root, "checkout", "--quiet", "main");
  return root;
}

/** Give the invoking fixture its own `node_modules`, as a real worktree has. */
function installed(root) {
  const result = pnpm(root, ...PREPARE);
  assert.equal(result.status, 0, `the fixture's own install failed: ${result.stderr}`);
  return root;
}

/**
 * Everything a run may not change about the invoking worktree.
 *
 * `.modules.yaml` is compared by content AND mtime: the symlink loan this tool
 * used to make let pnpm rewrite the lender's file with the same bytes, which a
 * content comparison alone would wave through.
 */
const snapshot = (repo) => {
  const modules = join(repo, "node_modules/.modules.yaml");
  return {
    head: git(repo, "rev-parse", "HEAD").stdout,
    branch: git(repo, "symbolic-ref", "HEAD").stdout,
    status: git(repo, "status", "--porcelain").stdout,
    worktrees: git(repo, "worktree", "list", "--porcelain").stdout,
    modules: existsSync(modules)
      ? { body: readFileSync(modules, "utf8"), mtimeMs: statSync(modules).mtimeMs }
      : null,
  };
};

const runGateOn = (root, ref) => {
  const tree = materialize(root, ref, runRoot());
  try {
    return spawnSync(process.execPath, ["gate/check.mjs"], { cwd: tree, encoding: "utf8" });
  } finally {
    dematerialize(root, tree);
  }
};

const cli = (root, ...args) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: "utf8" });

/**
 * The CLI under an environment of the test's choosing. `TMPDIR` is where the
 * CLI's `tmpdir()` creates its trees, so a test can audit the parent it owns.
 */
const cliIn = (root, env, ...args) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, encoding: "utf8", env });

// --- the contract refuses what it cannot judge -------------------------------

test("an empty counterpart list is refused, never answered green", () => {
  const error = thrown(() => parseArgs(["HEAD", "node gate/check.mjs", "   "]));
  assert.ok(error instanceof PreconditionError);
  assert.match(error.message, /nothing was measured/);
  assert.match(error.message, /not the same as green/);
  for (const bad of [[], [""], ["HEAD"], ["HEAD", "  ", "x"]]) {
    assert.ok(thrown(() => parseArgs(bad)) instanceof PreconditionError, JSON.stringify(bad));
  }
  assert.deepEqual(parseArgs(["HEAD", "node gate/check.mjs", "a  b"]), {
    ours: "HEAD",
    command: ["node", "gate/check.mjs"],
    counterparts: ["a", "b"],
  });
  // And through the CLI, where the refusal has to survive the exit-code wiring:
  // a run that measured nothing must not be readable as a clean one.
  const refused = cli(fixtureRepo(), "ours", GATE_COMMAND.join(" "), "");
  assert.equal(refused.status, EXIT.precondition);
  assert.match(refused.stderr, /nothing was measured/);
});

function assertExitMapping() {
  assert.equal(exitFor(new ConflictError("a", "b", "")), EXIT.conflict);
  assert.equal(exitFor(new PreconditionError("x", "y")), EXIT.precondition);
  assert.equal(exitFor(new TypeError("unexpected")), null);
}

test("the refs are resolved in the repository the caller is standing in", () => {
  const repo = fixtureRepo();
  assert.equal(realpathSync(invokingRootFrom(repo)), realpathSync(repo));
  assert.ok(
    thrown(() => invokingRootFrom(temp("merged-gates-bare-"))) instanceof PreconditionError,
  );
  // The mapping the CLI defers to, rather than a second copy of it in the
  // catch block: an unexpected error earns no exit code at all and rethrows.
  assertExitMapping();
});

test("the four exit codes are four distinct numbers", () => {
  assert.deepEqual(EXIT, { green: 0, gateFailed: 1, precondition: 2, conflict: 3 });
});

// --- a text conflict is not a red gate --------------------------------------

test("a text conflict exits on its own code, distinct from a failing gate", () => {
  const conflicting = fixtureRepo({ theirsCount: "4" });
  const error = thrown(() => mergedCommit(conflicting, "ours", "theirs"));
  assert.ok(error instanceof ConflictError);
  assert.match(error.message, /no tree was built/);

  const conflicted = cli(conflicting, "ours", GATE_COMMAND.join(" "), "theirs");
  assert.equal(conflicted.status, EXIT.conflict);
  // The report is on stdout, and the conflict's row says what to do next with
  // the gate exactly as it was passed, so it can be copied and run as is.
  assert.match(conflicted.stdout, /CONFLICT node gate\/check\.mjs — not run/);
  assert.match(
    conflicted.stdout,
    /\| CONFLICT \(content\): Merge conflict in packages\/a\/count\.txt/,
  );
  assert.ok(conflicted.stdout.includes(nextStep("theirs", GATE_COMMAND)), conflicted.stdout);
  assert.match(conflicted.stdout, /summary: 0 ok, 0 FAIL, 1 CONFLICT, 0 NOT RUN — exit 3/);
  assert.equal(conflicted.stderr, "");
  // The other half of the claim, measured in the same test rather than argued:
  // the SAME pair of branches with one character changed merges cleanly and
  // reaches the gate, which then fails on its own code. If both ended on 1
  // this file would still be green while the tool told a caller to resolve a
  // conflict that does not exist.
  const clean = cli(fixtureRepo({ lockfile: false }), "ours", GATE_COMMAND.join(" "), "theirs");
  assert.equal(clean.status, EXIT.gateFailed);
});

// --- every counterpart is measured before the tool answers -------------------

/** A branch off `main` that writes `files`, for a counterpart list longer than one. */
function branchFromMain(root, name, files) {
  git(root, "checkout", "--quiet", "-b", name, "main");
  for (const [rel, body] of Object.entries(files)) write(root, rel, body);
  commit(root, `${name} edits its own files`);
  git(root, "checkout", "--quiet", "main");
}

/**
 * The default fixture's `theirs` is the red counterpart; beside it, one that
 * touches nothing `ours` touches (green) and one that writes a different
 * published count on the line `ours` wrote (a text conflict).
 */
function threeCounterparts() {
  const repo = fixtureRepo({ lockfile: false });
  branchFromMain(repo, "green", { "README.md": "unrelated\n" });
  branchFromMain(repo, "conflicting", {
    "packages/b/members/four.txt": "four\n",
    "packages/a/count.txt": "4\n",
  });
  return repo;
}

const pairs = async (repo, counterparts) => {
  const treesRoot = runRoot();
  const result = await runPairs({
    invokingRoot: repo,
    ours: "ours",
    counterparts,
    command: GATE_COMMAND,
    treesRoot,
  });
  assert.deepEqual(readdirSync(treesRoot), [], "a merged tree was left behind");
  return result;
};

test("a green counterpart before a conflicting one keeps its row, and the run exits on the conflict", async () => {
  const repo = threeCounterparts();
  const { exitCode, report, probes } = await pairs(repo, ["green", "conflicting"]);
  assert.deepEqual(
    probes.map((probe) => probe.outcome),
    [OUTCOME.ok, OUTCOME.conflict],
  );
  assert.equal(exitCode, EXIT.conflict);
  assert.match(
    report,
    /## green \([0-9a-f]{9}\) — merged [0-9a-f]{9}\n {2}ok node gate\/check\.mjs/,
  );
  assert.match(
    report,
    /## conflicting \([0-9a-f]{9}\) — no merged tree\n {2}CONFLICT node gate\/check\.mjs/,
  );
  assert.ok(report.includes(nextStep("conflicting", GATE_COMMAND)), report);
  assert.match(report, /summary: 1 ok, 0 FAIL, 1 CONFLICT, 0 NOT RUN — exit 3$/);
});

test("a red counterpart after a conflicting one is still measured, and the red wins", async () => {
  const repo = threeCounterparts();
  const { exitCode, report, probes } = await pairs(repo, ["conflicting", "theirs"]);
  assert.deepEqual(
    probes.map((probe) => probe.outcome),
    [OUTCOME.conflict, OUTCOME.fail],
  );
  assert.equal(exitCode, EXIT.gateFailed);
  assert.match(report, /CONFLICT node gate\/check\.mjs/);
  // The gate really ran on the merged tree behind the conflict: the marker
  // and both sides' members. A row that only said FAIL could be a tool that
  // never got that far.
  assert.match(report, new RegExp(`${MARKER} members=4 published=3`));
  assert.match(report, /FAIL node gate\/check\.mjs/);
  assert.match(report, /summary: 0 ok, 1 FAIL, 1 CONFLICT, 0 NOT RUN — exit 1$/);
});

test("a gate that never ran outranks a conflict: red 1, then not-run 2, then conflict 3", async () => {
  const repo = threeCounterparts();
  const { exitCode, report, probes } = await pairs(repo, ["conflicting", "no-such-branch"]);
  assert.deepEqual(
    probes.map((probe) => probe.outcome),
    [OUTCOME.conflict, OUTCOME.notRun],
  );
  assert.equal(exitCode, EXIT.precondition);
  assert.match(report, /CONFLICT node gate\/check\.mjs/);
  assert.match(
    report,
    /## no-such-branch — no merged tree\n {2}NOT RUN node gate\/check\.mjs — git cannot resolve `no-such-branch`/,
  );
  assert.match(report, /fix: fetch the counterpart's branch/);
  assert.match(report, /summary: 0 ok, 0 FAIL, 1 CONFLICT, 1 NOT RUN — exit 2$/);
  // The whole order, pinned once at the mapping the report uses.
  const { ok, fail, conflict, notRun } = OUTCOME;
  assert.equal(exitForOutcomes([ok, conflict, notRun, fail]), EXIT.gateFailed);
  assert.equal(exitForOutcomes([conflict, notRun]), EXIT.precondition);
  assert.equal(exitForOutcomes([ok, conflict]), EXIT.conflict);
  assert.equal(exitForOutcomes([ok, ok]), EXIT.green);
});

test("the merged tree is red where both branches are green on their own base", async () => {
  const repo = fixtureRepo({ lockfile: false });
  // Anti-vacuity for the whole fixture: if either side were red alone, the
  // merged red would say nothing about the merge. Both are green, and both
  // print the marker — so the gate ran rather than skipped.
  for (const ref of ["ours", "theirs"]) {
    const alone = runGateOn(repo, ref);
    assert.equal(alone.status, 0, `${ref} is not green on its own base: ${alone.stderr}`);
    assert.match(alone.stdout, new RegExp(`${MARKER} members=3 published=3`), ref);
  }
  const { exitCode, report, probes } = await runPairs({
    invokingRoot: repo,
    ours: "ours",
    counterparts: ["theirs"],
    command: GATE_COMMAND,
    treesRoot: runRoot(),
  });
  assert.equal(exitCode, EXIT.gateFailed);
  assert.equal(probes.length, 1);
  assert.equal(probes[0].ok, false);
  // The merged tree really carried BOTH sides: four members against a
  // published three. A red that read `members=3` would be a merge that lost an
  // edit, not the collision this tool exists to find.
  assert.match(report, new RegExp(`${MARKER} members=4 published=3`));
  assert.match(report, /FAIL node gate\/check\.mjs/);
});

test("a counterpart that collides with nothing comes back green", async () => {
  const repo = fixtureRepo({ theirsCount: "2", theirsMember: null });
  git(repo, "checkout", "--quiet", "theirs");
  write(repo, "README.md", "unrelated\n");
  commit(repo, "theirs edits something else entirely");
  git(repo, "checkout", "--quiet", "main");
  const { exitCode, report } = await runPairs({
    invokingRoot: repo,
    ours: "ours",
    counterparts: ["theirs"],
    command: GATE_COMMAND,
    treesRoot: runRoot(),
  });
  assert.equal(exitCode, EXIT.green);
  assert.match(report, new RegExp(`ok ${GATE_COMMAND.join(" ").replace("/", "\\/")}`));
  // Prepared, and green: the install line is not a symptom of the red case.
  assert.match(report, PREPARED_LINE);
});

// --- nothing outside the merged tree is touched ------------------------------

test("the invoking worktree keeps its HEAD, its files and its sibling worktrees", async () => {
  const repo = fixtureRepo();
  const canary = join(temp("merged-gates-canary-"), "sibling");
  git(repo, "worktree", "add", "--detach", "--quiet", canary, "main");
  // The SECOND canary is the one a prune can reach, and without it this test
  // says nothing about pruning: `git worktree prune` drops only registrations
  // whose directory is gone, so the live canary above survives one. Measured by
  // injecting `git worktree prune` into the run — the live canary alone left
  // this test green, and a registration whose directory has been deleted
  // disappears from the porcelain the moment anything prunes.
  const stale = join(temp("merged-gates-stale-"), "sibling");
  git(repo, "worktree", "add", "--detach", "--quiet", stale, "main");
  const staleReal = realpathSync(stale);
  rmSync(dirname(stale), { recursive: true, force: true });

  write(repo, "untracked-note.txt", "left by the operator\n");
  const before = snapshot(repo);
  assert.match(before.branch, /refs\/heads\/main/);
  assert.ok(before.worktrees.includes(realpathSync(canary)), "the canary was never registered");
  assert.ok(before.worktrees.includes(staleReal), "the prunable canary was never registered");

  const treesRoot = runRoot();
  await runPairs({
    invokingRoot: repo,
    ours: "ours",
    counterparts: ["theirs"],
    command: GATE_COMMAND,
    treesRoot,
  });

  const after = snapshot(repo);
  // BEFORE the porcelain comparison, and that order is the whole point: the
  // registration list is one of the fields compared below, so a deepEqual
  // placed first wins the race and reports a prune as an unexplained diff of
  // two multi-line strings. Measured — with `worktree prune` injected into the
  // run, this assertion is the one that prints.
  assert.ok(after.worktrees.includes(staleReal), "a prune dropped the stale registration");
  assert.deepEqual(after, before, "the invoking worktree was checked out, reset or pruned");
  assert.ok(existsSync(canary), "the canary worktree's directory was removed");
  assert.deepEqual(readdirSync(treesRoot), [], "a merged tree was left behind");
});

function assertShellSyntaxRefused() {
  const quoted = thrown(() =>
    parseArgs(["HEAD", 'node gate/check.mjs --name "two words"', "theirs"]),
  );
  assert.ok(quoted instanceof PreconditionError);
  assert.match(quoted.message, /quoted argument/);
  for (const gate of [
    "pnpm a:check && pnpm b:check",
    "pnpm a:check&&pnpm b:check",
    "pnpm a:check || pnpm b:check",
    "pnpm a:check | tail",
    "pnpm a:check > out.log",
    "pnpm a:check; pnpm b:check",
    "pnpm a:check 2>&1",
  ]) {
    const joined = thrown(() => parseArgs(["HEAD", gate, "theirs"]));
    assert.ok(joined instanceof PreconditionError, gate);
    assert.match(joined.message, /once for each gate.*package\.json script/, gate);
  }
  for (const gate of [
    GATE_COMMAND.join(" "),
    "pnpm exec turbo run typecheck --filter=@matchwire/db",
    "node --test --test-name-pattern=A|B gate/check.test.mjs",
  ]) {
    assert.deepEqual(parseArgs(["HEAD", gate, "theirs"]).command, gate.split(" "));
  }
}

// --- what never ran is a precondition, never the merged tree's red -----------

test("a gate that never started, and a ref that does not resolve, are not gate failures", () => {
  const repo = fixtureRepo({ theirsCount: "2", theirsMember: null, lockfile: false });

  // A binary that cannot be spawned: `status` is null, which is not 0 — so an
  // unread `error` puts this checkout's typo on the counterpart's row as a
  // FAIL with an empty diagnostic, and the caller then copies that exit code
  // into a PR body as a finding about the other unit.
  const missing = cli(repo, "ours", "definitely-not-a-real-binary --x", "theirs");
  assert.equal(missing.status, EXIT.precondition);
  assert.notEqual(missing.status, EXIT.gateFailed);
  assert.match(missing.stdout, /NOT RUN definitely-not-a-real-binary --x — the gate never started/);
  assert.match(missing.stdout, /definitely-not-a-real-binary \(ENOENT\)/);
  assert.match(missing.stdout, /summary: 0 ok, 0 FAIL, 0 CONFLICT, 1 NOT RUN — exit 2/);

  // A ref that does not resolve: `git merge-tree` spends exit 1 on this too,
  // and 1 is the conflict's code here. The tree is what tells them apart, and
  // this branch prints none.
  const unresolvable = thrown(() => mergedCommit(repo, "ours", "no-such-branch"));
  assert.ok(unresolvable instanceof PreconditionError, `got ${unresolvable?.constructor?.name}`);
  assert.ok(!(unresolvable instanceof ConflictError));
  assert.match(unresolvable.message, /no tree was printed/);
  // Anti-vacuity: the very same exit code still reaches ConflictError when a
  // tree WAS printed, so this is a split of exit 1 rather than its retirement.
  assert.ok(
    thrown(() => mergedCommit(fixtureRepo({ theirsCount: "4" }), "ours", "theirs")) instanceof
      ConflictError,
  );

  // A quote or a shell operator: `words()` splits on whitespace and no shell
  // runs, so accepting either would run a different command than the one the
  // report names. An operator character inside a word is an argument and passes.
  assertShellSyntaxRefused();
});

// --- a signal is nobody's red --------------------------------------------------

/**
 * A gate that is red at once where `theirs` is merged in. Anywhere else it
 * writes a file, so a test knows that it runs, and waits for the file `end`.
 * It also ends when the directory is gone, so a failed test leaves none behind.
 */
const WAITING_GATE = `import { existsSync, writeFileSync } from "node:fs";
if (existsSync("packages/b/members/four.txt")) process.exit(1);
const dir = process.argv[2];
writeFileSync(dir + "/started-" + process.pid, "");
setInterval(() => { if (existsSync(dir + "/end") || !existsSync(dir)) process.exit(0); }, 20);
`;

/** The default fixture with two more counterparts that collide with nothing. */
function waitingFixture({ lockfile = false } = {}) {
  const repo = fixtureRepo({ lockfile });
  for (const name of ["first", "second"]) branchFromMain(repo, name, { [`${name}.md`]: "x\n" });
  return repo;
}

/** A PATH on which `pnpm` is the waiting gate, for a signal during the install. */
function pathWithWaitingPnpm(gate, dir) {
  const bin = temp("merged-gates-bin-");
  const script = `#!/bin/sh\nexec '${process.execPath}' '${gate}' '${dir}'\n`;
  writeFileSync(join(bin, "pnpm"), script, { mode: 0o755 });
  return `${bin}:${process.env.PATH}`;
}

/**
 * The command in a process group of its own, sent `signal` while a gate waits,
 * or the install with `install`: the whole group, as Ctrl-C does, or the tool
 * alone. `end` is written after the signal, so a tool that ignores it finishes
 * too, and the test fails on what it reports.
 */
async function interruptedRun({ counterparts, signal, group, install = false }) {
  const trees = runRoot();
  const dir = temp("merged-gates-signal-");
  const gate = join(temp("merged-gates-gate-"), "waiting.mjs");
  writeFileSync(gate, WAITING_GATE);
  const child = spawn(
    process.execPath,
    [SCRIPT, "ours", `node ${gate} ${dir}`, counterparts.join(" ")],
    {
      cwd: waitingFixture({ lockfile: install }),
      env: {
        ...process.env,
        TMPDIR: trees,
        ...(install ? { PATH: pathWithWaitingPnpm(gate, dir) } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      output += chunk;
    });
  }
  const closed = once(child, "close");
  const started = () => readdirSync(dir).filter((name) => name.startsWith("started-")).length;
  while (started() === 0) {
    const running = child.exitCode === null && child.signalCode === null;
    assert.ok(running, `the tool ended before its gate waited: ${output}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  process.kill(group ? -child.pid : child.pid, signal);
  writeFileSync(join(dir, "end"), "");
  const [status] = await closed;
  assert.equal(started(), 1, `a step started after the signal: ${output}`);
  assert.deepEqual(readdirSync(trees), [], "a merged tree was left behind");
  return { status, output };
}

for (const { signal, group, install } of [
  { signal: "SIGINT", group: true, install: false },
  { signal: "SIGTERM", group: false, install: false },
  { signal: "SIGTERM", group: false, install: true },
]) {
  const receiver = group ? "the process group" : "the tool alone";
  const step = install ? "the install" : "a gate";
  test(`${signal} to ${receiver} during ${step} leaves every counterpart not run`, async () => {
    const { status, output } = await interruptedRun({
      counterparts: ["first", "second"],
      signal,
      group,
      install,
    });
    assert.equal(status, EXIT.precondition, output);
    assert.equal(output.match(new RegExp(`NOT RUN .* interrupted by ${signal}`, "g"))?.length, 2);
    assert.match(output, /summary: 0 ok, 0 FAIL, 0 CONFLICT, 2 NOT RUN — exit 2/);
  });
}

test("a red measured before the signal stays, and the run exits on it", async () => {
  const { status, output } = await interruptedRun({
    counterparts: ["theirs", "first"],
    signal: "SIGINT",
    group: true,
  });
  assert.equal(status, EXIT.gateFailed, output);
  assert.match(output, /summary: 0 ok, 1 FAIL, 0 CONFLICT, 1 NOT RUN — exit 1/);
});

test("a gate that a signal ended is not run, and the next counterpart is measured", async () => {
  const gate = join(temp("merged-gates-gate-"), "killed.mjs");
  writeFileSync(
    gate,
    `import { existsSync } from "node:fs";
if (existsSync("packages/b/members/four.txt")) process.exit(1);
process.kill(process.pid, "SIGKILL");
`,
  );
  const { exitCode, report, probes } = await runPairs({
    invokingRoot: waitingFixture(),
    ours: "ours",
    counterparts: ["first", "theirs"],
    command: ["node", gate],
    treesRoot: runRoot(),
  });
  assert.deepEqual(
    probes.map((probe) => probe.outcome),
    [OUTCOME.notRun, OUTCOME.fail],
  );
  assert.equal(exitCode, EXIT.gateFailed);
  assert.match(report, /NOT RUN .* the gate was ended by SIGKILL/);
});

test("a removal that a signal stopped halfway is completed before the tool ends", () => {
  const bin = temp("merged-gates-bin-");
  const stops = join(bin, "stops");
  const real = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
if [ "$1 $2" = "worktree remove" ] && [ "$(cat '${stops}' 2>/dev/null)" != xx ]; then
  printf x >> '${stops}'; rm -f "$4/.git"; kill -INT $$
fi
exec '${real}' "$@"
`,
    { mode: 0o755 },
  );
  const trees = runRoot();
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: trees };
  const repo = fixtureRepo({ lockfile: false });
  const before = snapshot(repo);
  const result = cliIn(repo, env, "ours", GATE_COMMAND.join(" "), "theirs");
  assert.equal(result.status, EXIT.gateFailed, result.stdout + result.stderr);
  // Stopped twice: the second time is the one that leaves the rest to the exit.
  assert.equal(readFileSync(stops, "utf8"), "xx");
  assert.deepEqual(snapshot(repo), before, "the merged tree is still registered");
  assert.deepEqual(readdirSync(trees), [], "the merged tree outlived its stopped removal");
});

// --- the merged tree's dependencies are its own ------------------------------

/**
 * The regression seed: the loan this tool used to make, applied by hand to the
 * same tree, is still refused by pnpm. It is planted so the pin can go red —
 * a pnpm that one day accepts a symlinked `node_modules` would turn this
 * assertion over, and that is the signal to revisit how the tree is prepared,
 * not a reason to keep installing out of habit.
 */
function assertOldLoanStillRefused(repo) {
  const tree = materialize(repo, "main", runRoot());
  const link = join(tree, "node_modules");
  try {
    const lent = join(repo, "node_modules");
    assert.ok(existsSync(lent), "the fixture had nothing to lend");
    symlinkSync(lent, link);
    const refused = spawnSync("pnpm", PNPM_GATE.slice(1), {
      cwd: tree,
      encoding: "utf8",
      env: gateEnv(process.env),
    });
    const said = `${refused.stdout}${refused.stderr}`;
    assert.notEqual(refused.status, 0, "pnpm ran the script over a symlinked node_modules");
    assert.match(said, /UNSAFE_TASK_RUN_STATE_PATH/);
    assert.doesNotMatch(said, new RegExp(MARKER), "the gate ran before the refusal");
  } finally {
    // The link goes first, so the removal never meets the lender's directory.
    if (existsSync(link)) unlinkSync(link);
    dematerialize(repo, tree);
  }
}

test("a pnpm package script starts in the merged tree, and its workspace import resolves there", async () => {
  const repo = installed(fixtureRepo());
  const before = snapshot(repo);
  const treesRoot = runRoot();
  const { exitCode, report, probes } = await runPairs({
    invokingRoot: repo,
    ours: "ours",
    counterparts: ["theirs"],
    command: PNPM_GATE,
    treesRoot,
  });
  assert.equal(exitCode, EXIT.gateFailed);
  // `members=4` is the only count that reads as the MERGED tree's `b`: the
  // invoking checkout's has two members and ours alone has three. A `2` here
  // would be the import resolving through the lender's modules — the shape
  // that let a counterpart's schema change never reach the gate.
  assert.match(report, new RegExp(`${MARKER} members=4 published=3`));
  assert.match(report, PREPARED_LINE);
  assert.equal(probes[0].note, null);
  assert.doesNotMatch(report, /nothing prepared/);
  assert.deepEqual(readdirSync(treesRoot), [], "a merged tree was left behind");
  // The invoking worktree's own install is not the merged tree's: untouched.
  assert.deepEqual(snapshot(repo), before, "the invoking worktree's node_modules were written");

  assertOldLoanStillRefused(repo);
});

test("a merged tree without a lockfile runs its gate with nothing prepared, and says so", async () => {
  const repo = fixtureRepo({ lockfile: false });
  const { exitCode, report, probes } = await runPairs({
    invokingRoot: repo,
    ours: "ours",
    counterparts: ["theirs"],
    command: GATE_COMMAND,
    treesRoot: runRoot(),
  });
  assert.equal(exitCode, EXIT.gateFailed);
  assert.match(report, new RegExp(`${MARKER} members=4 published=3`));
  assert.match(report, /note: no pnpm-lock\.yaml in the merged tree — nothing prepared/);
  assert.doesNotMatch(report, /prepared:/);
  assert.equal(probes[0].prepared, null);
});

test("a counterpart whose lockfile differs from the invoking worktree's is prepared from its own, and judged", async () => {
  const repo = installed(fixtureRepo({ edge: "theirs" }));
  const invokingLock = readFileSync(join(repo, "pnpm-lock.yaml"), "utf8");
  const theirsLock = git(repo, "show", "theirs:pnpm-lock.yaml").stdout;
  assert.notEqual(invokingLock, theirsLock, "the fixture must spell the two lockfiles differently");
  assert.match(theirsLock, /b:\n\s+specifier: workspace:\*/);
  const { exitCode, report } = await runPairs({
    invokingRoot: repo,
    ours: "ours",
    counterparts: ["theirs"],
    command: PNPM_GATE,
    treesRoot: runRoot(),
  });
  // Judged, on the gate's own code — not refused for a lockfile that is not
  // this checkout's. The install came from the merged tree's lockfile, which
  // is the one that carries the edge the gate needs.
  assert.equal(exitCode, EXIT.gateFailed);
  assert.match(report, PREPARED_LINE);
  assert.match(report, new RegExp(`${MARKER} members=4 published=3`));
});

/** A PATH holding git alone — node is spawned by absolute path, pnpm by name. */
function pathWithoutPnpm() {
  const bin = temp("merged-gates-bin-");
  const gitBinary = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  symlinkSync(gitBinary, join(bin, "git"));
  return bin;
}

test("dependencies pnpm cannot prepare are a precondition, and the tree is swept", () => {
  // (a) A lockfile out of date with the manifests: `theirs` added the edge and
  //     never re-wrote the lockfile. pnpm's own refusal, on this tool's exit 2,
  //     with pnpm's words in stderr — and the gate's marker nowhere.
  const repo = installed(fixtureRepo({ edge: "theirs-unlocked" }));
  const before = snapshot(repo);
  const trees = runRoot();
  const outdated = cliIn(
    repo,
    { ...process.env, TMPDIR: trees },
    "ours",
    PNPM_GATE.join(" "),
    "theirs",
  );
  assert.equal(outdated.status, EXIT.precondition, `${outdated.stdout}${outdated.stderr}`);
  assert.notEqual(outdated.status, EXIT.gateFailed);
  assert.match(outdated.stdout, /NOT RUN pnpm --filter a gate/);
  assert.match(outdated.stdout, /nothing was judged/);
  assert.match(outdated.stdout, /ERR_PNPM_OUTDATED_LOCKFILE/);
  assert.doesNotMatch(`${outdated.stdout}${outdated.stderr}`, new RegExp(MARKER));
  assert.deepEqual(readdirSync(trees), [], "the merged tree outlived pnpm's refusal");
  assert.deepEqual(snapshot(repo), before);

  // (b) No pnpm on PATH at all: nothing started, so nothing was judged. The
  //     tree was already materialized when the spawn failed, and it still goes.
  const swept = runRoot();
  const missing = cliIn(
    repo,
    { ...process.env, PATH: pathWithoutPnpm(), TMPDIR: swept },
    "ours",
    PNPM_GATE.join(" "),
    "theirs",
  );
  assert.equal(missing.status, EXIT.precondition, `${missing.stdout}${missing.stderr}`);
  assert.match(missing.stdout, /pnpm never started/);
  assert.match(missing.stdout, /nothing was judged/);
  assert.deepEqual(readdirSync(swept), [], "the merged tree outlived the failed spawn");
  assert.deepEqual(snapshot(repo), before);
});

test("two runs at once, each under its own trees root, finish on their own verdicts and leave nothing", async () => {
  const repo = installed(fixtureRepo());
  const runs = [runRoot(), runRoot()].map((trees) => {
    const child = spawn(process.execPath, [SCRIPT, "ours", PNPM_GATE.join(" "), "theirs"], {
      cwd: repo,
      env: { ...process.env, TMPDIR: trees },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    return once(child, "close").then(([status]) => ({ trees, status, output }));
  });
  for (const { trees, status, output } of await Promise.all(runs)) {
    assert.equal(status, EXIT.gateFailed, output);
    assert.match(output, new RegExp(`${MARKER} members=4 published=3`));
    assert.match(output, PREPARED_LINE);
    assert.deepEqual(readdirSync(trees), [], "a concurrent run left its tree behind");
  }
});

// --- the helpers that stand a tree up and take it down ------------------------

test("an unresolvable ref leaves no directory behind", () => {
  const repo = fixtureRepo();
  const treesRoot = runRoot();
  const error = thrown(() => materialize(repo, "0".repeat(40), treesRoot));
  assert.ok(error instanceof PreconditionError, String(error));
  assert.deepEqual(
    readdirSync(treesRoot),
    [],
    "a refused worktree add must not leak its temp directory",
  );
});

test("the process-wide teardown safeguard is installed, exactly once", () => {
  // The per-counterpart `finally` is the first safeguard. This is the second —
  // the one that runs when a signal arrives mid-run and no `finally` ever will.
  // Measured in a CLEAN child: this process already carries `exit` listeners
  // from the test runner, so a count > 0 here would prove nothing.
  const probe = `
    import { installSafetyNet } from ${JSON.stringify(SCRIPT)};
    const events = ["exit", "SIGINT", "SIGTERM", "SIGHUP"];
    const count = () => events.map((e) => process.listenerCount(e));
    const before = count();
    installSafetyNet();
    const after = count();
    installSafetyNet();
    console.log(JSON.stringify({ before, after, again: count() }));
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  const { before, after, again } = JSON.parse(run.stdout);
  assert.deepEqual(
    after,
    before.map((n) => n + 1),
    "each of exit/SIGINT/SIGTERM/SIGHUP must gain exactly one handler",
  );
  assert.deepEqual(again, after, "a second run must not add a second set of handlers");
  installSafetyNet();
});

function measureFakePass() {
  const dir = temp("merged-gates-env-");
  const file = join(dir, "inner.test.mjs");
  writeFileSync(
    file,
    `import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("x", () => assert.equal(1, 2));\n`,
  );
  const run = (environment) =>
    spawnSync(process.execPath, ["--test", file], { encoding: "utf8", env: environment }).status;
  assert.equal(run({ ...process.env, NODE_TEST_CONTEXT: "child-v8" }), 0, "the trap itself");
  assert.equal(run(gateEnv({ ...process.env, NODE_TEST_CONTEXT: "child-v8" })), 1);
}

test("the gate environment is scrubbed of what would fake a pass", () => {
  const env = gateEnv({ NODE_TEST_CONTEXT: "child-v8", PATH: "/usr/bin" });
  assert.equal("NODE_TEST_CONTEXT" in env, false);
  assert.equal(env.PATH, "/usr/bin");

  // The reason, measured rather than asserted from documentation: a failing
  // `node --test` that inherits the variable reports success.
  measureFakePass();
});

// --- the temp path is canonicalized, and that is load-bearing ----------------

test("merged trees are created under the canonical parent, which is what lets the gate run", async () => {
  const real = temp("merged-gates-real-");
  const linked = join(temp("merged-gates-link-"), "trees");
  symlinkSync(real, linked);
  assert.notEqual(linked, realpathSync(linked), "the fixture must spell the parent two ways");

  const repo = fixtureRepo({ lockfile: false });
  const { report } = await runPairs({
    invokingRoot: repo,
    ours: "ours",
    counterparts: ["theirs"],
    command: GATE_COMMAND,
    treesRoot: linked,
  });
  // The gate's CLI branch fired: it printed its marker from inside a tree
  // reached through the symlinked spelling of the parent.
  assert.match(report, new RegExp(`${MARKER} members=4`));

  // And the trap it was spared, performed rather than predicted: the same
  // guarded script invoked through an uncanonical path asserts NOTHING and
  // still exits 0. That is the false green that canonicalization prevents.
  const tree = materialize(repo, "main", linked);
  try {
    assert.equal(dirname(tree), realpathSync(linked));
    assert.ok(!tree.startsWith(`${linked}/`), "the tree kept the symlinked spelling");
    const uncanonical = join(linked, tree.slice(realpathSync(linked).length + 1), "gate/check.mjs");
    const skipped = spawnSync(process.execPath, [uncanonical], { cwd: tree, encoding: "utf8" });
    assert.equal(skipped.status, 0);
    assert.equal(skipped.stdout.trim(), "", "the guard fired through the uncanonical spelling");
    const fired = spawnSync(process.execPath, [join(tree, "gate/check.mjs")], {
      cwd: tree,
      encoding: "utf8",
    });
    assert.match(fired.stdout, new RegExp(MARKER), "the canonical spelling did not run the gate");
  } finally {
    dematerialize(repo, tree);
  }
});
