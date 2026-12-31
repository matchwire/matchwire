// Acceptance tests for ensure-deps.mjs: completion is keyed on the known-good
// marker written only
// after a successful install — a bare node_modules directory (a partial,
// failed install) triggers a repair install; the marker (also written by
// worktree-create) makes `just worktree` a no-op here. A failed install is
// LOUD (exit 1 + stderr); a live concurrent install (fresh lock) is skipped;
// a stale lock (killed install) is broken and the install proceeds. With
// `--wait` (`just main-sync`) a live install is waited for instead. The
// command is `pnpm install --frozen-lockfile` behind the `launcher` of the
// consumer's `harness.config.mjs`: a fake `pnpm` and `mise` in front of PATH
// record what the hook spawns when no seam is set, and a config the reader
// rejects is LOUD on both streams. Driven as a child process with fixture env,
// like the hook runtime does.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  depsCurrent,
  depsMarkerPath,
  lockfileDigest,
  writeDepsMarker,
} from "../packages/harness/src/deps-marker.mjs";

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
const SCRIPT = join(SCRIPTS_DIR, "ensure-deps.mjs");
// A child handed stdin and awaited synchronously ends on its own timeout: no
// test time limit reaches a body blocked in a sync child (docs/decisions/0178).
const CHILD_TIMEOUT_MS = 150_000;
const HOOK_CLOSURE = {
  "ensure-deps.mjs": SCRIPT,
  "hook-common.mjs": join(SCRIPTS_DIR, "hook-common.mjs"),
  "deps-marker.mjs": join(SCRIPTS_DIR, "deps-marker.mjs"),
  "harness-config.mjs": join(SCRIPTS_DIR, "harness-config.mjs"),
};

const FIXTURES = makeTempDir("ensure-deps-fixtures-");
const FAKE = join(FIXTURES, "fake-install.mjs");
writeFileSync(
  FAKE,
  `import { appendFileSync } from "node:fs";
const [traceFile, exitCode] = process.argv.slice(2);
appendFileSync(traceFile, "install\\n");
if (Number(exitCode) !== 0) process.stderr.write("EACCES: registry unreachable");
process.exitCode = Number(exitCode);
`,
);

// A `pnpm` and a `mise` in front of PATH: each appends its name and argv to
// MW_TEST_TRACE and exits as MW_TEST_EXIT says — what the hook spawns with NO
// seam set, which is every real session's case.
const BIN = join(FIXTURES, "bin");
mkdirSync(BIN);
for (const name of ["pnpm", "mise"]) {
  writeFileSync(
    join(BIN, name),
    `#!/bin/sh\nprintf '%s %s\\n' "${name}" "$*" >> "$MW_TEST_TRACE"\nexit "\${MW_TEST_EXIT:-0}"\n`,
    { mode: 0o755 },
  );
}
const writeConfig = (root, config) =>
  writeFileSync(join(root, "harness.config.mjs"), `export default ${JSON.stringify(config)};\n`);

function makeRoot({ withMarker = false, withNodeModules = withMarker } = {}) {
  const root = makeTempDir("ensure-deps-root-");
  if (withNodeModules) mkdirSync(join(root, "node_modules"));
  if (withMarker) writeDepsMarker(root);
  return { root, trace: join(root, "trace.log") };
}

function run(root, { exitCode = 0, trace }) {
  const { CLAUDE_PROJECT_DIR: _stripped, ...baseEnv } = process.env;
  return spawnSync(process.execPath, [SCRIPT], {
    input: "{}",
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
    cwd: root,
    env: {
      ...baseEnv,
      CLAUDE_PROJECT_DIR: root,
      MW_ENSURE_DEPS_INSTALL_CMD: `${process.execPath} ${FAKE} ${trace} ${exitCode}`,
    },
  });
}

/** The hook with the fakes on PATH and no seam — the real command, behind the config's launcher. */
function runOnPath(root, { trace, exitCode = 0, seam }) {
  const { CLAUDE_PROJECT_DIR: _s, MW_ENSURE_DEPS_INSTALL_CMD: _seam, ...baseEnv } = process.env;
  return spawnSync(process.execPath, [SCRIPT], {
    input: "{}",
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
    cwd: root,
    env: {
      ...baseEnv,
      CLAUDE_PROJECT_DIR: root,
      PATH: `${BIN}:${process.env.PATH}`,
      MW_TEST_TRACE: trace,
      MW_TEST_EXIT: String(exitCode),
      ...(seam ? { MW_ENSURE_DEPS_INSTALL_CMD: seam } : {}),
    },
  });
}

function readTrace(trace) {
  return existsSync(trace) ? readFileSync(trace, "utf8").split("\n").filter(Boolean) : [];
}

test("no config and no seam → the hook spawns `pnpm install --frozen-lockfile` as spelled", () => {
  const { root, trace } = makeRoot();
  const result = runOnPath(root, { trace });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readTrace(trace), ["pnpm install --frozen-lockfile"]);
  assert.match(result.stdout, /installed dependencies/);
  assert.ok(depsCurrent(root));
});

test("`launcher` goes in front of the install command, and a failure names both on one line", () => {
  const { root, trace } = makeRoot();
  writeConfig(root, { launcher: "mise exec --" });
  const result = runOnPath(root, { trace, exitCode: 1 });
  assert.equal(result.status, 1);
  assert.deepEqual(readTrace(trace), ["mise exec -- pnpm install --frozen-lockfile"]);
  const line = /^ensure-deps: `mise exec -- pnpm install --frozen-lockfile` FAILED in /;
  assert.match(result.stderr, line);
  assert.match(result.stdout, line);
  assert.match(result.stderr, /`mise exec -- pnpm install --frozen-lockfile` exited 1/);
  assert.ok(!existsSync(depsMarkerPath(root)));
});

test("the MW_ENSURE_DEPS_INSTALL_CMD seam wins over the config, launcher included", () => {
  const { root, trace } = makeRoot();
  writeConfig(root, { launcher: "mise exec --" });
  const result = runOnPath(root, {
    trace,
    seam: `${process.execPath} ${FAKE} ${trace}-seam 0`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readTrace(trace), [], "neither the launcher nor pnpm ran");
  assert.deepEqual(readTrace(`${trace}-seam`), ["install"]);
});

test("a harness.config.mjs the reader rejects → exit 1, both streams name the file and the key, nothing spawns", () => {
  const { root, trace } = makeRoot();
  writeConfig(root, { install: "pnpm install" });
  const result = runOnPath(root, { trace });
  assert.equal(result.status, 1);
  for (const stream of [result.stdout, result.stderr]) {
    assert.match(stream, /^ensure-deps: harness\.config\.mjs: unknown key install \(known: /);
  }
  assert.deepEqual(readTrace(trace), []);
  assert.ok(!existsSync(depsMarkerPath(root)));
  assert.ok(!existsSync(join(root, ".mw-ensure-deps.lock")));
});

test("known-good marker present → no install, exit 0, silent", () => {
  // Use the package writer so the hook has to recognize its output.
  const { root, trace } = makeRoot({ withMarker: true });
  assert.ok(depsCurrent(root));
  const result = run(root, { trace });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.deepEqual(readTrace(trace), [], "a completed install must never be repeated");
});

test("node_modules copied from another checkout, marker included → the copy gets its own install, once", () => {
  // The Claude desktop app fills a worktree this way, without the node_modules
  // of the workspace packages.
  const { root: source } = makeRoot({ withMarker: true });
  const { root: copy, trace } = makeRoot();
  for (const root of [source, copy])
    writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  writeDepsMarker(source);
  cpSync(join(source, "node_modules"), join(copy, "node_modules"), { recursive: true });
  assert.ok(depsCurrent(source));
  assert.ok(!depsCurrent(copy), "the marker names the checkout it was copied from");
  assert.equal(run(copy, { trace }).status, 0);
  assert.ok(depsCurrent(copy));
  assert.equal(run(copy, { trace }).status, 0);
  assert.deepEqual(readTrace(trace), ["install"]);
});

test("a marker that holds the lockfile's digest alone → not installed", () => {
  const { root } = makeRoot({ withMarker: true });
  writeFileSync(depsMarkerPath(root), `${lockfileDigest(root)}\n`);
  assert.ok(!depsCurrent(root));
});

test("no node_modules → the install runs once, exit 0, marker written, lock released, no .env seeded", () => {
  const { root, trace } = makeRoot();
  // The agent-created-worktree bootstrap is the tempting second place to seed
  // a .env from the example. It must stay out: the repo-root .env is
  // maintainer-owned and `just install` is its only creator (ADR-0125).
  writeFileSync(join(root, ".env.example"), "DATABASE_URL=\n");
  const result = run(root, { trace });
  assert.equal(result.status, 0);
  assert.deepEqual(readTrace(trace), ["install"]);
  assert.match(result.stdout, /installed dependencies/);
  assert.ok(existsSync(depsMarkerPath(root)), "success must be recorded in the marker");
  assert.ok(depsCurrent(root), "the hook wrote the digest the package's reader accepts");
  assert.ok(!existsSync(join(root, ".mw-ensure-deps.lock")), "the lock must be released");
  assert.ok(!existsSync(join(root, ".env")), "dependency install only — no .env is written");
});

test("install fails → exit 1, stderr carries FAILED + the command output, no marker, lock released", () => {
  const { root, trace } = makeRoot();
  const result = run(root, { exitCode: 1, trace });
  assert.equal(result.status, 1, "a failed install must not be silently ignored");
  assert.match(result.stderr, /FAILED/);
  assert.match(result.stderr, /registry unreachable/, "the install's own output must surface");
  assert.ok(!existsSync(depsMarkerPath(root)), "a failed install must not look completed");
  assert.ok(!existsSync(join(root, ".mw-ensure-deps.lock")), "the lock must be released");
});

test("live concurrent install (fresh lock) → skipped with a notice, exit 0, no second install", () => {
  const { root, trace } = makeRoot();
  mkdirSync(join(root, ".mw-ensure-deps.lock"));
  const result = run(root, { trace });
  assert.equal(result.status, 0, "a concurrent install is a skip, never a failure");
  assert.match(result.stdout, /another install is already running/);
  assert.deepEqual(readTrace(trace), []);
});

test("lockfile changed after the marker (pull/rebase) → the install runs again for THIS checkout", () => {
  const { root, trace } = makeRoot();
  writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: 9\n# resolution A\n");
  writeDepsMarker(root);
  writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: 9\n# resolution B\n");
  const result = run(root, { trace });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    readTrace(trace),
    ["install"],
    "a marker for a different lockfile must not count as installed",
  );
  const rerun = run(root, { trace });
  assert.equal(rerun.status, 0);
  assert.deepEqual(readTrace(trace), ["install"], "the refreshed marker matches the new lockfile");
});

test("stale lock (killed install, >30min old) → broken, the install proceeds", () => {
  const { root, trace } = makeRoot();
  const lock = join(root, ".mw-ensure-deps.lock");
  mkdirSync(lock);
  const past = (Date.now() - 45 * 60 * 1000) / 1000;
  utimesSync(lock, past, past);
  const result = run(root, { trace });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readTrace(trace), ["install"], "a stale lock must not suppress the bootstrap");
  assert.ok(existsSync(depsMarkerPath(root)));
  assert.ok(!existsSync(lock));
});

test("--wait: a live install is waited for, never doubled, and its marker is the answer", () => {
  const { root, trace } = makeRoot();
  const second = join(root, "second.log");
  // The first hook's install starts the second hook while the lock is held.
  const install = join(root, "install.mjs");
  writeFileSync(
    install,
    `import { spawn } from "node:child_process";
import { appendFileSync, openSync } from "node:fs";
appendFileSync(${JSON.stringify(trace)}, "install\\n");
const out = openSync(${JSON.stringify(second)}, "a");
spawn("sh", ["-c", '"$0" "$1" --wait </dev/null; echo "exit $?"', process.execPath, ${JSON.stringify(SCRIPT)}], {
  detached: true,
  stdio: ["ignore", out, out],
}).unref();
await new Promise((resolve) => setTimeout(resolve, 1000));
`,
  );
  const result = runOnPath(root, { trace, seam: `${process.execPath} ${install}` });
  assert.equal(result.status, 0, result.stderr);
  const ended = spawnSync(
    "sh",
    ["-c", 'until grep -q "^exit" "$0"; do sleep 0.1; done; cat "$0"', second],
    { encoding: "utf8", timeout: CHILD_TIMEOUT_MS },
  );
  assert.equal(ended.stdout, "exit 0\n", "no skip notice and no install of its own");
  assert.deepEqual(readTrace(trace), ["install"]);
});

test("--wait: an install that outlasts the wait is a failure that names the lock", () => {
  const { root, trace } = makeRoot();
  mkdirSync(join(root, ".mw-ensure-deps.lock"));
  const result = spawnSync(process.execPath, [SCRIPT, "--wait"], {
    input: "{}",
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
    cwd: root,
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, MW_ENSURE_DEPS_WAIT_MS: "1" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /another install still holds .*\.mw-ensure-deps\.lock/);
  assert.deepEqual(readTrace(trace), []);
});

test("a lockfile that moves during the install is not recorded as installed", () => {
  const { root, trace } = makeRoot();
  const lockfile = join(root, "pnpm-lock.yaml");
  writeFileSync(lockfile, "# resolution A\n");
  const install = join(root, "install.mjs");
  writeFileSync(
    install,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(lockfile)}, "# resolution B\\n");
`,
  );
  const result = runOnPath(root, { trace, seam: `${process.execPath} ${install}` });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!depsCurrent(root), "resolution B was never installed");
});

function scanImports(source) {
  const specifiers = [
    ...source.matchAll(/^[ \t]*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gm),
    ...source.matchAll(/^[ \t]*import\s*["']([^"']+)["']/gm),
    ...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g),
  ].map((match) => match[1]);
  // A relative path that tunnels into node_modules/ still needs the install.
  const violations = specifiers.filter(
    (specifier) =>
      !(specifier.startsWith("node:") || /^\.\.?\//.test(specifier)) ||
      specifier.includes("node_modules/"),
  );
  if (/\bcreateRequire\b|\brequire\s*\(/.test(source)) violations.push("<CommonJS escape hatch>");
  return { specifiers, violations };
}

test("the hook's closure imports only node: builtins and relative paths — it runs before the install it gates", () => {
  // A bare specifier (`@matchwire/harness/deps-marker`) would throw ERR_MODULE_NOT_FOUND
  // from the very hook that installs; the scan keeps the relative form honest.
  const seen = [];
  for (const [name, path] of Object.entries(HOOK_CLOSURE)) {
    const { specifiers, violations } = scanImports(readFileSync(path, "utf8"));
    assert.deepEqual(violations, [], `${name} imports by bare specifier`);
    seen.push(...specifiers);
  }
  assert.ok(
    seen.includes("./deps-marker.mjs"),
    "the scan no longer sees the relative import this hook certainly has",
  );
  assert.ok(
    seen.includes("./harness-config.mjs"),
    "The scan missed the config reader that hook-common re-exports.",
  );
  assert.ok(seen.includes("node:child_process"), "the scan no longer sees the one builtin it has");
});
