// The standing walk for the rule in docs/decisions/0178: a call that waits for
// a child synchronously (`spawnSync`, `execFileSync`, `execSync`) and hands it
// stdin (`input`) writes `timeout` in the same options object. Without it, a
// child whose read of stdin never wakes blocks the caller for good — a test's
// time limit is serviced by the event loop the synchronous call is holding.
//
// The reader, and what it does and does not see, is `sync-child-calls.mjs`.
// This file pins the extensions the walk reads, holds the walk to the files
// git tracks, and holds the ledger of calls whose options are not written at
// the call.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  judgeSyncChildCalls,
  SOURCE_EXTENSIONS,
  SYNC_CHILD_CALLS,
  syncChildCalls,
  walkSources,
  walkSyncChildCalls,
} from "./sync-child-calls.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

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

/**
 * Files carrying a synchronous child call whose options are not written at
 * the call, with the number of such calls and why no `input` travels through
 * them without a timeout. A new row is added by reading the call and every
 * caller that feeds it.
 */
const OPAQUE_OPTIONS = {
  "apps/backend/src/quality-write-inventory.test.ts": {
    calls: 1,
    why: "a module mock that forwards the options of the code under test to the real execFileSync; those options are written at the call sites this walk reads",
  },
  "packages/harness/src/agent-views.test.mjs": {
    calls: 1,
    why: "`runSync` spreads its callers' options, and its callers pass `root` and `env` only",
  },
  "packages/harness/src/learning/harness-learning-local.test.ts": {
    calls: 1,
    why: "a module mock that forwards the options of the code under test to the real execFileSync; those options are written at the call sites this walk reads",
  },
  "packages/harness/src/watch-pr-fixtures.mjs": {
    calls: 1,
    why: "the options variable is built a few lines above from `encoding`, `timeout`, `env` and `cwd`",
  },
  "packages/harness/src/worktree-safety.mjs": {
    calls: 1,
    why: "`run` spreads its callers' options, and no caller passes `input`",
  },
  "scripts/dev-ports.test.mjs": {
    calls: 1,
    why: "the spread is a literal that holds `cwd` or nothing",
  },
};
const opaqueCounts = (ledger) =>
  Object.fromEntries(Object.entries(ledger).map(([file, row]) => [file, row.calls]));

/** A tree under a temp directory holding `files` (`{ path: text }`). */
function plant(files) {
  const root = makeTempDir("mw-sync-child-timeouts-");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const judgePlanted = (files, ledger = {}) =>
  judgeSyncChildCalls(walkSyncChildCalls(plant(files)), ledger);

test("no synchronous child call in the tree hands over stdin without a timeout", () => {
  assert.deepEqual(
    judgeSyncChildCalls(walkSyncChildCalls(REPO_ROOT), opaqueCounts(OPAQUE_OPTIONS)),
    [],
  );
});

test("the walk sees the tree: the calls known to carry both `input` and `timeout`", () => {
  const calls = walkSyncChildCalls(REPO_ROOT);
  for (const file of ["scripts/brand-geometry.mjs", "packages/harness/src/review-receipt.ts"]) {
    assert.ok(
      calls.some((call) => call.file === file && call.input && call.timeout),
      `${file} must show a synchronous child call with input and timeout`,
    );
  }
});

test("the walk's extensions are pinned, and it hides no tracked source file", () => {
  assert.deepEqual(SOURCE_EXTENSIONS, [
    ".ts",
    ".tsx",
    ".mts",
    ".cts",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
  ]);

  // The skip list and the dot-directory pruning are named by hand; git says
  // whether they swallowed a file that is part of the repository.
  const listed = spawnSync("git", ["ls-files", "-z"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(listed.status, 0, `git ls-files: ${listed.stderr}`);
  const tracked = listed.stdout
    .split("\0")
    .filter((file) => SOURCE_EXTENSIONS.some((ext) => file.endsWith(ext)))
    .filter((file) => existsSync(join(REPO_ROOT, file)));
  assert.ok(tracked.length > 3000, `git lists ${tracked.length} source files`);
  const walked = new Set(walkSources(REPO_ROOT));
  assert.deepEqual(
    tracked.filter((file) => !walked.has(file)),
    [],
    "a tracked source file the walk does not reach — add its directory to DOT_ROOTS, or take its name off SKIPPED_DIRS",
  );
});

test("the walk prunes the skipped names and dot-directories, and enters the hook sources", () => {
  const bad =
    'import { spawnSync } from "node:child_process";\nspawnSync("x", [], { input: "" });\n';
  const root = plant({
    "node_modules/pkg/index.js": bad,
    "apps/web/dist/out.js": bad,
    "apps/web/build/out.js": bad,
    "packages/db/coverage/out.js": bad,
    ".claude/worktrees/other/scripts/old.mjs": bad,
    "harness/.apm/hooks/scripts/copy.mjs": bad,
    "scripts/deep/er/tool.mts": bad,
    "notes.md": bad,
  });
  assert.deepEqual(walkSources(root), [
    "harness/.apm/hooks/scripts/copy.mjs",
    "scripts/deep/er/tool.mts",
  ]);
  assert.deepEqual(
    judgeSyncChildCalls(walkSyncChildCalls(root), {}).map((finding) => finding.split(": ")[0]),
    ["harness/.apm/hooks/scripts/copy.mjs:2", "scripts/deep/er/tool.mts:2"],
  );
});

test("each of the three calls is refused when it hands over stdin without a timeout", () => {
  // `execSync` takes its options second; the other two take an argument list first.
  const head = (name) => (name === "execSync" ? `${name}("cmd", ` : `${name}("cmd", ["a"], `);
  const forms = {
    "named input": (name) => `${head(name)}{ input: payload, encoding: "utf8" });`,
    "shorthand input": (name) => `${head(name)}{ input });`,
    "quoted key": (name) => `${head(name)}{ "input": payload });`,
    "as a property": (name) => `cp.${head(name)}{ input: payload });`,
    "as a quoted property": (name) => `cp["${name}"]("cmd", { input: payload });`,
    "in parentheses": (name) => `(${name})("cmd", { input: payload });`,
    "under a type assertion": (name) => `(cp.${name} as any)!("cmd", { input: payload });`,
    "options as the second argument": (name) => `${name}("cmd", { input: payload });`,
    "inside a function": (name) => `const run = (payload) => ${head(name)}{ input: payload });`,
  };
  for (const name of SYNC_CHILD_CALLS) {
    for (const [label, write] of Object.entries(forms)) {
      const red = write(name);
      const findings = judgePlanted({ "scripts/a.ts": `// line one\n${red}\n` });
      assert.equal(findings.length, 1, `${name}, ${label}: ${JSON.stringify(findings)}`);
      assert.match(findings[0], new RegExp(`^scripts/a\\.ts:2: ${name} hands the child stdin`));

      const green = red.replace(/ \}\);$/, ", timeout: 150_000 });");
      assert.notEqual(green, red);
      assert.deepEqual(judgePlanted({ "scripts/a.ts": `${green}\n` }), [], `${name}, ${label}`);
    }
  }
});

test("a renamed import and a renamed destructuring are followed inside their file", () => {
  const findings = judgePlanted({
    "scripts/a.ts":
      'import { execFileSync as real } from "node:child_process";\nreal("git", ["x"], { input: "a" });\n',
    "scripts/b.cjs":
      'const { spawnSync: run } = require("node:child_process");\nrun("git", ["x"], { input: "a" });\n',
    "scripts/c.ts":
      'import { execFileSync as real } from "node:child_process";\nreal("git", ["x"], { input: "a", timeout: 1 });\n',
  });
  assert.deepEqual(
    findings.map((finding) => finding.split(" hands")[0]),
    ["scripts/a.ts:2: execFileSync", "scripts/b.cjs:2: spawnSync"],
  );
});

test("a call without `input`, and an async spawn with one, are not this rule's", () => {
  assert.deepEqual(
    judgePlanted({
      "scripts/a.mjs": [
        'spawnSync("git", ["status"], { encoding: "utf8" });',
        'execSync("git status");',
        'execFileSync("git", ["status"]);',
        'spawn("cat", [], { input: "x" });',
        'const options = { input: "not a call" };',
      ].join("\n"),
    }),
    [],
  );
});

test("options not written at the call are refused until the file is in the ledger with the right count", () => {
  const opaque = {
    variable: 'spawnSync("cmd", ["a"], options);',
    "variable as the second argument": 'execFileSync("cmd", options);',
    "execSync variable": 'execSync("cmd", options);',
    "spread in the literal": 'spawnSync("cmd", ["a"], { encoding: "utf8", ...options });',
    "spread argument": "spawnSync(...invocation);",
    "computed key": 'spawnSync("cmd", ["a"], { [key]: payload });',
  };
  for (const [label, line] of Object.entries(opaque)) {
    const files = { "scripts/wrap.mjs": `${line}\n` };
    const unlisted = judgePlanted(files);
    assert.equal(unlisted.length, 1, `${label}: ${JSON.stringify(unlisted)}`);
    assert.match(unlisted[0], /^scripts\/wrap\.mjs:1: the options of this synchronous child call/);
    assert.deepEqual(judgePlanted(files, { "scripts/wrap.mjs": 1 }), [], label);
  }

  const two = { "scripts/wrap.mjs": `${opaque.variable}\n${opaque["spread argument"]}\n` };
  const miscounted = judgePlanted(two, { "scripts/wrap.mjs": 1 });
  assert.equal(miscounted.length, 1);
  assert.match(
    miscounted[0],
    /^scripts\/wrap\.mjs: 2 synchronous child calls .* the ledger says 1/,
  );
  assert.deepEqual(judgePlanted(two, { "scripts/wrap.mjs": 2 }), []);

  const stale = judgePlanted(
    { "scripts/plain.mjs": 'execSync("cmd");\n' },
    { "scripts/gone.mjs": 1 },
  );
  assert.equal(stale.length, 1);
  assert.match(stale[0], /^scripts\/gone\.mjs: the ledger says 1 .* remove the row/);

  // A spread never excuses an `input` written beside it.
  const both = judgePlanted(
    { "scripts/wrap.mjs": 'spawnSync("cmd", [], { ...options, input: "x" });\n' },
    { "scripts/wrap.mjs": 1 },
  );
  assert.equal(both.length, 1);
  assert.match(both[0], /hands the child stdin/);
});

test("a file the parser cannot read is refused, never read as holding no calls", () => {
  assert.throws(
    () => syncChildCalls("scripts/broken.mjs", 'spawnSync("cmd", [], { input: "x" \n'),
    /scripts\/broken\.mjs:\d+: the TypeScript parser cannot read this file/,
  );
  // A file that names none of the three is never parsed.
  assert.deepEqual(syncChildCalls("scripts/other.mjs", "this is { not code"), []);
});
