import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeDepsMarker } from "../packages/harness/src/deps-marker.mjs";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

// Every temp directory this file makes, removed once its tests are done.
const TEMP_DIRS = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}
after(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true });
});

// The hook sources live in the apm package; this suite stays in scripts/,
// because a file under harness/ moves the package's locked content hash.
const SCRIPTS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "harness",
  ".apm",
  "hooks",
  "scripts",
);
const SCRIPT = join(SCRIPTS_DIR, "stop-gate.mjs");
// The hooks' one declaration: apm writes it into .claude/settings.json and
// .codex/hooks.json, and `pnpm agents:check` holds those equal to it.
const HOOKS_JSON = join(SCRIPTS_DIR, "..", "hooks.json");

// Fake check command: records its run into a trace file, optionally emits
// output, then exits with the requested code. Paths come from mkdtemp (no
// whitespace), matching the gate's whitespace-split command seam.
const FIXTURES = makeTempDir("stop-gate-fixtures-");
const FAKE = join(FIXTURES, "fake-check.mjs");
writeFileSync(
  FAKE,
  `import { appendFileSync } from "node:fs";
const [traceFile, name, exitCode, mode] = process.argv.slice(2);
appendFileSync(traceFile, (mode === "where" ? name + "@" + process.cwd() : name) + "\\n");
if (mode === "huge") {
  // 2MB: well past the spec's >100KB bound AND past spawnSync's 1MB default
  // maxBuffer, so this also guards against ENOBUFS demoting a red check to
  // the non-blocking internal-error path.
  process.stdout.write("x".repeat(2_000_000) + "\\nUNIQUE_TAIL_MARKER_END");
} else if (mode === "output") {
  process.stdout.write(name + " found problems\\nERROR_SUMMARY_" + name.toUpperCase());
}
// exitCode (not process.exit): a large pending stdout write to a pipe would
// otherwise be truncated before the tail marker flushes.
process.exitCode = Number(exitCode);
`,
);

// A launcher that records the words after it instead of running them: what
// stands in for `mise exec --` (the first argument is its trace file).
const LAUNCHER = join(FIXTURES, "fake-launcher.mjs");
writeFileSync(
  LAUNCHER,
  `import { appendFileSync } from "node:fs";
const [traceFile, ...words] = process.argv.slice(2);
appendFileSync(traceFile, words.join(" ") + "\\n");
`,
);
const writeConfig = (root, config) =>
  writeFileSync(join(root, "harness.config.mjs"), `export default ${JSON.stringify(config)};\n`);

function makeRoot({ withNodeModules = true } = {}) {
  const root = makeTempDir("stop-gate-root-");
  if (withNodeModules) {
    // Known-good marker = a completed install for this checkout
    // (ensure-deps.mjs); a bare node_modules would be treated as a partial
    // install and repaired.
    mkdirSync(join(root, "node_modules"));
    writeDepsMarker(root);
  }
  return { root, trace: join(root, "trace.log") };
}

function fakeCmd(trace, name, exitCode, mode = "quiet") {
  return `${process.execPath} ${FAKE} ${trace} ${name} ${exitCode} ${mode}`;
}

function readTrace(trace) {
  return existsSync(trace) ? readFileSync(trace, "utf8").split("\n").filter(Boolean) : [];
}

// A caller's GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE (a git hook running this
// suite) would point every git call, the fixtures' and the gate's, at the
// caller's repository instead of the fixture's.
const OWN_GIT_ENV = { ...process.env };
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete OWN_GIT_ENV[key];

function runGate({
  root,
  cwd,
  agentsCmd,
  lintCmd,
  typecheckCmd,
  installCmd,
  blockCap,
  stdin = "{}",
  claudeProjectDir = true,
  seams = true,
  extraEnv = {},
}) {
  // Codex runs the gate cwd-relative with no CLAUDE_PROJECT_DIR anywhere in
  // its environment, so strip the real session's value before opting back in.
  // MW_ENSURE_DEPS_INSTALL_CMD always points at a fake: a test must never run
  // a real `pnpm install` against a fixture root.
  const { CLAUDE_PROJECT_DIR: _stripped, ...baseEnv } = OWN_GIT_ENV;
  return spawnSync(process.execPath, [SCRIPT], {
    input: stdin,
    encoding: "utf8",
    timeout: 150_000,
    cwd: cwd ?? root,
    env: {
      ...baseEnv,
      ...(claudeProjectDir ? { CLAUDE_PROJECT_DIR: root } : {}),
      ...(blockCap ? { MW_STOP_GATE_BLOCK_CAP: String(blockCap) } : {}),
      // Default: a green no-trace command, so existing trace-order assertions
      // stay about lint/typecheck; tests about view drift pass agentsCmd.
      // `seams: false` sets none of the three, so the config's commands run.
      ...(seams
        ? {
            MW_STOP_GATE_AGENTS_CMD: agentsCmd ?? `${process.execPath} --version`,
            MW_STOP_GATE_LINT_CMD: lintCmd,
            MW_STOP_GATE_TYPECHECK_CMD: typecheckCmd,
          }
        : {}),
      MW_ENSURE_DEPS_INSTALL_CMD:
        installCmd ?? join(FIXTURES, "no-such-install-binary-for-stop-gate-test"),
      ...extraEnv,
    },
  });
}

/** The excerpt of the one failing check: between its section line and the instruction. */
function excerptOf(stderr) {
  const open = "output tail ---\n";
  const start = stderr.indexOf(open) + open.length;
  const end = stderr.indexOf("\nstop-gate: fix the failures");
  assert.ok(start > open.length && end > start, "one section, then the instruction");
  return stderr.slice(start, end);
}

test("both checks green → exit 0, stdout and stderr empty (silent stop)", () => {
  const { root, trace } = makeRoot();
  const result = runGate({
    root,
    lintCmd: fakeCmd(trace, "lint", 0),
    typecheckCmd: fakeCmd(trace, "typecheck", 0),
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
});

test("generated-view drift blocks the stop and runs with the other checks", () => {
  const { root, trace } = makeRoot();
  const result = runGate({
    root,
    agentsCmd: fakeCmd(trace, "agents", 1, "output"),
    lintCmd: fakeCmd(trace, "lint", 0),
    typecheckCmd: fakeCmd(trace, "typecheck", 0),
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /pnpm agents:check/);
  assert.match(result.stderr, /ERROR_SUMMARY_AGENTS/);
  assert.deepEqual(readTrace(trace), ["agents", "lint", "typecheck"]);
});

test("lint fails, typecheck green → exit 2, stderr names pnpm run lint with its output excerpt, and typecheck still ran", () => {
  const { root, trace } = makeRoot();
  const result = runGate({
    root,
    lintCmd: fakeCmd(trace, "lint", 1, "output"),
    typecheckCmd: fakeCmd(trace, "typecheck", 0),
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /pnpm run lint/);
  assert.match(
    result.stderr,
    /ERROR_SUMMARY_LINT/,
    "summary must excerpt the failing check's output",
  );
  assert.deepEqual(readTrace(trace), ["lint", "typecheck"], "both checks must run to completion");
});

test("both checks fail → exit 2, stderr mentions both failures", () => {
  const { root, trace } = makeRoot();
  const result = runGate({
    root,
    lintCmd: fakeCmd(trace, "lint", 1, "output"),
    typecheckCmd: fakeCmd(trace, "typecheck", 1, "output"),
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /ERROR_SUMMARY_LINT/);
  assert.match(result.stderr, /ERROR_SUMMARY_TYPECHECK/);
  assert.deepEqual(readTrace(trace), ["lint", "typecheck"]);
});

test("huge failing output (>100KB) → stderr ≤ 8,000 chars and the excerpt is the TAIL of the output", () => {
  const { root, trace } = makeRoot();
  const result = runGate({
    root,
    lintCmd: fakeCmd(trace, "lint", 1, "huge"),
    typecheckCmd: fakeCmd(trace, "typecheck", 0),
  });
  assert.equal(result.status, 2);
  assert.ok(
    result.stderr.length <= 8000,
    `stderr must stay within the 8,000-char budget (got ${result.stderr.length})`,
  );
  assert.match(
    result.stderr,
    /UNIQUE_TAIL_MARKER_END/,
    "the excerpt must come from the output tail",
  );
});

test("node_modules missing + install fails → checks never spawn, exit 1, and stderr explains that checks cannot run", () => {
  const { root, trace } = makeRoot({ withNodeModules: false });
  const result = runGate({
    root,
    lintCmd: fakeCmd(trace, "lint", 1, "output"),
    typecheckCmd: fakeCmd(trace, "typecheck", 1, "output"),
    installCmd: fakeCmd(trace, "install", 1),
  });
  assert.equal(result.status, 1, "an unrunnable check must not block stopping (exit 1, not 2)");
  assert.deepEqual(readTrace(trace), ["install"], "the bootstrap runs; the checks never do");
  const firstLine = result.stderr.split("\n")[0];
  assert.match(firstLine, /FAILED/);
  assert.match(firstLine, /checks cannot run/);
});

test("node_modules missing + install succeeds → the gate bootstraps and the checks run", () => {
  const { root, trace } = makeRoot({ withNodeModules: false });
  const result = runGate({
    root,
    lintCmd: fakeCmd(trace, "lint", 0),
    typecheckCmd: fakeCmd(trace, "typecheck", 0),
    installCmd: fakeCmd(trace, "install", 0),
  });
  assert.equal(result.status, 0);
  assert.deepEqual(readTrace(trace), ["install", "lint", "typecheck"]);
});

test("malformed stdin JSON → checks run normally and the verdict-driven exit code stands (green 0 / red 2)", () => {
  const green = makeRoot();
  const greenResult = runGate({
    root: green.root,
    lintCmd: fakeCmd(green.trace, "lint", 0),
    typecheckCmd: fakeCmd(green.trace, "typecheck", 0),
    stdin: "this is not json {",
  });
  assert.equal(greenResult.status, 0);
  assert.equal(greenResult.stderr, "");
  assert.deepEqual(readTrace(green.trace), ["lint", "typecheck"]);

  const red = makeRoot();
  const redResult = runGate({
    root: red.root,
    lintCmd: fakeCmd(red.trace, "lint", 1, "output"),
    typecheckCmd: fakeCmd(red.trace, "typecheck", 0),
    stdin: "this is not json {",
  });
  assert.equal(redResult.status, 2);
  assert.match(redResult.stderr, /pnpm run lint/);
});

test("stop_hook_active: true + failing check → still exit 2, with a re-block line in the summary", () => {
  const { root, trace } = makeRoot();
  const result = runGate({
    root,
    lintCmd: fakeCmd(trace, "lint", 1, "output"),
    typecheckCmd: fakeCmd(trace, "typecheck", 0),
    stdin: JSON.stringify({ hook_event_name: "Stop", stop_hook_active: true }),
  });
  assert.equal(result.status, 2, "a hook-driven continuation must keep blocking while red");
  assert.match(result.stderr, /stop_hook_active/, "the summary must flag the repeated block");
});

test("internal error (check command cannot be spawned) → exit 1, never exit 2", () => {
  const { root, trace } = makeRoot();
  const result = runGate({
    root,
    lintCmd: join(root, "nonexistent-binary-for-stop-gate-test"),
    typecheckCmd: fakeCmd(trace, "typecheck", 0),
  });
  assert.equal(result.status, 1, "a gate bug must be a notice, not a block");
  assert.match(result.stderr, /internal error/);
});

test("hooks.json registers the Stop gate script", () => {
  const settings = JSON.parse(readFileSync(HOOKS_JSON, "utf8"));
  const stopEntries = settings.hooks?.Stop ?? [];
  const commands = stopEntries.flatMap((entry) =>
    (entry.hooks ?? []).filter((hook) => hook.type === "command").map((hook) => hook.command),
  );
  assert.ok(
    commands.includes("node ./scripts/stop-gate.mjs"),
    "the Stop hook must invoke node ./scripts/stop-gate.mjs",
  );
});

test("no CLAUDE_PROJECT_DIR (the Codex hook environment) → the gate resolves the repo from cwd", () => {
  const { root, trace } = makeRoot();
  const result = runGate({
    root,
    lintCmd: fakeCmd(trace, "lint", 0),
    typecheckCmd: fakeCmd(trace, "typecheck", 0),
    claudeProjectDir: false,
  });
  assert.equal(result.status, 0);
  assert.deepEqual(readTrace(trace), ["lint", "typecheck"], "both checks must run from cwd alone");
});

test("started from a subdirectory with no CLAUDE_PROJECT_DIR → the gate resolves the repo root via git", () => {
  const { root, trace } = makeRoot();
  git(root, "init", "-q");
  const sub = join(root, "apps", "web");
  mkdirSync(sub, { recursive: true });
  const result = runGate({
    root,
    cwd: sub,
    lintCmd: fakeCmd(trace, "lint", 0),
    typecheckCmd: fakeCmd(trace, "typecheck", 0),
    claudeProjectDir: false,
  });
  assert.equal(
    result.status,
    0,
    `subdirectory start must find the root, not bootstrap the subdir: ${result.stderr}`,
  );
  assert.deepEqual(readTrace(trace), ["lint", "typecheck"]);
});

test("the hook payload's cwd resolves the root when env and process cwd say nothing", () => {
  const { root, trace } = makeRoot();
  const elsewhere = makeTempDir("stop-gate-elsewhere-");
  const result = runGate({
    root,
    cwd: elsewhere,
    lintCmd: fakeCmd(trace, "lint", 0),
    typecheckCmd: fakeCmd(trace, "typecheck", 0),
    claudeProjectDir: false,
    stdin: JSON.stringify({ hook_event_name: "Stop", cwd: root }),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readTrace(trace), ["lint", "typecheck"]);
});

test("runtime-neutral cap releases after N consecutive red blocks with exit 1, then starts counting again", () => {
  const { root, trace } = makeRoot();
  const red = () =>
    runGate({
      root,
      blockCap: 2,
      lintCmd: fakeCmd(trace, "lint", 1, "output"),
      typecheckCmd: fakeCmd(trace, "typecheck", 0),
    });
  assert.equal(red().status, 2, "block 1");
  assert.equal(red().status, 2, "block 2 (at the cap)");
  const released = red();
  assert.equal(released.status, 1, "block 3 exceeds the cap and must release");
  assert.match(released.stderr, /releasing this stop/);
  assert.match(released.stderr, /REMAIN red/, "the release must not read as success");
  assert.equal(red().status, 2, "after the counter reset, the gate blocks the next red again");
});

test("a green stop resets the consecutive-block counter", () => {
  const { root, trace } = makeRoot();
  const run = (lintExit) =>
    runGate({
      root,
      blockCap: 2,
      lintCmd: fakeCmd(trace, "lint", lintExit, lintExit === 0 ? "quiet" : "output"),
      typecheckCmd: fakeCmd(trace, "typecheck", 0),
    });
  assert.equal(run(1).status, 2);
  assert.equal(run(0).status, 0);
  const state = join(root, "node_modules", ".cache", "mw-stop-gate-blocks");
  assert.ok(!existsSync(state), "green must clear the block state");
  assert.equal(run(1).status, 2, "after green the count starts over");
  assert.equal(run(1).status, 2);
  assert.equal(run(1).status, 1, "cap counts only the consecutive reds since the last green");
});

test("a harness.config.mjs the reader rejects → exit 1 internal error naming the file and the key; no check spawns", () => {
  const { root, trace } = makeRoot();
  writeFileSync(join(root, "harness.config.mjs"), 'export default { install: "pnpm install" };\n');
  const result = runGate({
    root,
    lintCmd: fakeCmd(trace, "lint", 0),
    typecheckCmd: fakeCmd(trace, "typecheck", 0),
  });
  assert.equal(result.status, 1, "a config error is a notice, never a block");
  assert.match(
    result.stderr,
    /^stop-gate: internal error \(harness\.config\.mjs: unknown key install \(known: /,
  );
  assert.deepEqual(readTrace(trace), [], "the checks never ran");
});

test("the config's check table runs in order, each row's seam derived from its key, and the summary names every row by its command, without the launcher or the seam", () => {
  const { root, trace } = makeRoot();
  writeConfig(root, {
    launcher: "no-such-launcher --",
    stopGate: {
      checks: [
        // The command is unrunnable on purpose: only the seam derived from the
        // key (MW_STOP_GATE_FORMAT_CMD) can make this row run.
        { key: "format", command: "no-such-format-binary --check" },
        { key: "agents", command: "pnpm agents:check" },
        { key: "lint", command: "pnpm run lint" },
        { key: "typecheck", command: "pnpm run typecheck" },
      ],
    },
  });
  const result = runGate({
    root,
    agentsCmd: fakeCmd(trace, "agents", 0),
    lintCmd: fakeCmd(trace, "lint", 0),
    typecheckCmd: fakeCmd(trace, "typecheck", 0),
    extraEnv: { MW_STOP_GATE_FORMAT_CMD: fakeCmd(trace, "format", 1, "output") },
  });
  assert.equal(result.status, 2, result.stderr);
  assert.deepEqual(readTrace(trace), ["format", "agents", "lint", "typecheck"]);
  assert.match(
    result.stderr,
    /^stop-gate: no-such-format-binary --check failed — you cannot stop yet\.$/m,
  );
  assert.match(result.stderr, /^--- no-such-format-binary --check \(exit 1\) — output tail ---$/m);
  assert.match(result.stderr, /ERROR_SUMMARY_FORMAT/);
  assert.match(
    result.stderr,
    /get `no-such-format-binary --check`, `pnpm agents:check`, `pnpm run lint` and `pnpm run typecheck` green before stopping\.$/m,
  );
});

test("`launcher` goes in front of every check's command, and a row's seam replaces it whole", () => {
  const { root, trace } = makeRoot();
  writeConfig(root, {
    launcher: `${process.execPath} ${LAUNCHER} ${trace}`,
    stopGate: {
      checks: [
        { key: "agents", command: "agents-check" },
        { key: "lint", command: "lint --max-warnings 0" },
        { key: "typecheck", command: "typecheck" },
      ],
    },
  });
  const result = runGate({
    root,
    seams: false,
    extraEnv: { MW_STOP_GATE_TYPECHECK_CMD: fakeCmd(trace, "typecheck-by-seam", 0) },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readTrace(trace), [
    "agents-check",
    "lint --max-warnings 0",
    "typecheck-by-seam",
  ]);
});

test("`fixedTextReserve` is what the budget keeps from the tails — one red check gets 8000 − reserve (7200 by default)", () => {
  const red = (root, trace) =>
    runGate({
      root,
      lintCmd: fakeCmd(trace, "lint", 1, "huge"),
      typecheckCmd: fakeCmd(trace, "typecheck", 0),
    });
  const byDefault = makeRoot();
  const narrow = red(byDefault.root, byDefault.trace);
  assert.equal(narrow.status, 2);
  assert.equal(excerptOf(narrow.stderr).length, 7200);
  const wide = makeRoot();
  writeConfig(wide.root, { stopGate: { fixedTextReserve: 4000 } });
  const reserved = red(wide.root, wide.trace);
  assert.equal(reserved.status, 2);
  assert.equal(excerptOf(reserved.stderr).length, 4000);
  assert.match(excerptOf(reserved.stderr), /UNIQUE_TAIL_MARKER_END$/);
});

test("without a config, the cap release and the instruction name every default check", () => {
  const { root, trace } = makeRoot();
  const red = () =>
    runGate({
      root,
      blockCap: 1,
      lintCmd: fakeCmd(trace, "lint", 1, "output"),
      typecheckCmd: fakeCmd(trace, "typecheck", 0),
    });
  const blocked = red();
  assert.equal(blocked.status, 2);
  assert.match(
    blocked.stderr,
    /get `pnpm agents:check`, `pnpm run lint` and `pnpm run typecheck` green before stopping\.$/m,
  );
  const released = red();
  assert.equal(released.status, 1);
  assert.match(
    released.stderr,
    /run `pnpm agents:check`, `pnpm run lint` and `pnpm run typecheck` and fix them before shipping\./,
  );
});

// A fixture repository: one tracked file, committed, with a remote-tracking
// ref at that commit, so its HEAD is reachable from the remotes. Run with no
// user hooks or signing, whatever the machine's git config says.
const GIT_FIXTURE_CONFIG = [
  "-c",
  "user.name=stop-gate-test",
  "-c",
  "user.email=stop-gate-test@example.invalid",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.hooksPath=/dev/null",
];
function git(cwd, ...args) {
  const result = spawnSync("git", [...GIT_FIXTURE_CONFIG, ...args], {
    cwd,
    encoding: "utf8",
    env: OWN_GIT_ENV,
  });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
}

function makeRepo({ withNodeModules = true } = {}) {
  const repo = makeRoot({ withNodeModules });
  git(repo.root, "init", "-q", "-b", "main");
  writeFileSync(join(repo.root, "tracked.txt"), "one\n");
  git(repo.root, "add", "tracked.txt");
  git(repo.root, "commit", "-q", "-m", "first");
  git(repo.root, "update-ref", "refs/remotes/origin/main", "HEAD");
  return repo;
}

function addWorktree(repo) {
  const tree = join(makeTempDir("stop-gate-worktree-"), "wt");
  git(repo.root, "worktree", "add", "-q", "-b", "wt", tree);
  mkdirSync(join(tree, "node_modules"));
  writeDepsMarker(tree);
  return tree;
}

const stopIn = (cwd) => JSON.stringify({ hook_event_name: "Stop", cwd });

test("a worktree session of the same repository: the payload cwd's worktree is checked, not CLAUDE_PROJECT_DIR's tree", () => {
  const repo = makeRepo();
  const tree = addWorktree(repo);
  writeFileSync(join(tree, "tracked.txt"), "changed in the worktree only\n");
  const sub = join(tree, "sub");
  mkdirSync(sub);
  const result = runGate({
    root: repo.root,
    lintCmd: fakeCmd(repo.trace, "lint", 0, "where"),
    typecheckCmd: fakeCmd(repo.trace, "typecheck", 0, "where"),
    stdin: stopIn(sub),
  });
  assert.equal(result.status, 0, result.stderr);
  const where = realpathSync(tree);
  assert.deepEqual(readTrace(repo.trace), [`lint@${where}`, `typecheck@${where}`]);
});

test("a payload cwd in another repository: CLAUDE_PROJECT_DIR's tree is checked", () => {
  const repo = makeRepo();
  writeFileSync(join(repo.root, "tracked.txt"), "changed in CLAUDE_PROJECT_DIR's tree\n");
  const other = makeRepo();
  const result = runGate({
    root: repo.root,
    lintCmd: fakeCmd(repo.trace, "lint", 0, "where"),
    typecheckCmd: fakeCmd(repo.trace, "typecheck", 0, "where"),
    stdin: stopIn(other.root),
  });
  assert.equal(result.status, 0, result.stderr);
  const where = realpathSync(repo.root);
  assert.deepEqual(readTrace(repo.trace), [`lint@${where}`, `typecheck@${where}`]);
});

test("a tree with no tracked change and HEAD on a remote → exit 0 silent: no install, no check, and the block count is cleared", () => {
  const repo = makeRepo({ withNodeModules: false });
  const state = join(repo.root, "node_modules", ".cache", "mw-stop-gate-blocks");
  mkdirSync(dirname(state), { recursive: true });
  writeFileSync(state, "3");
  writeFileSync(join(repo.root, "untracked.txt"), "an untracked file does not count\n");
  const result = runGate({
    root: repo.root,
    lintCmd: fakeCmd(repo.trace, "lint", 1, "output"),
    typecheckCmd: fakeCmd(repo.trace, "typecheck", 1, "output"),
    installCmd: fakeCmd(repo.trace, "install", 0),
    stdin: stopIn(repo.root),
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "");
  assert.deepEqual(readTrace(repo.trace), []);
  assert.ok(!existsSync(state), "the block count must be cleared");
});

test("a tracked change, or a commit no remote reaches, makes the tree's checks run and a red one block", () => {
  const changed = makeRepo();
  writeFileSync(join(changed.root, "tracked.txt"), "changed\n");
  const unpushed = makeRepo();
  writeFileSync(join(unpushed.root, "tracked.txt"), "committed, not pushed\n");
  git(unpushed.root, "commit", "-q", "-am", "local only");
  for (const { root, trace } of [changed, unpushed]) {
    const result = runGate({
      root,
      lintCmd: fakeCmd(trace, "lint", 1, "output"),
      typecheckCmd: fakeCmd(trace, "typecheck", 0),
      stdin: stopIn(root),
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /ERROR_SUMMARY_LINT/);
    assert.deepEqual(readTrace(trace), ["lint", "typecheck"]);
  }
});
