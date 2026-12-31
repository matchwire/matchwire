// Acceptance tests for post-write.mjs: the single
// PostToolUse entry point runs its steps strictly serialized in order
// (two parallel hook commands raced on Codex),
// lets the FIRST step alone read the hook payload from the stdin it inherits,
// forwards every step's stderr, and exits 2 when any step failed. Steps are
// faked via the MW_POST_WRITE_STEPS seam.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { syncChildCalls } from "./sync-child-calls.mjs";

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
const SCRIPT = join(SCRIPTS_DIR, "post-write.mjs");

const FIXTURES = makeTempDir("post-write-fixtures-");
const STEP = join(FIXTURES, "fake-step.mjs");
writeFileSync(
  STEP,
  `import { appendFileSync, readFileSync } from "node:fs";
const [traceFile, name, exitCode] = process.argv.slice(2);
let stdin = "";
try { stdin = readFileSync(0, "utf8"); } catch {}
appendFileSync(traceFile, JSON.stringify({ name, stdin }) + "\\n");
if (Number(exitCode) !== 0) process.stderr.write(name + " went wrong\\n");
process.exitCode = Number(exitCode);
`,
);

// The seam takes script paths; each fake needs its own argv, so wrap each
// configuration in a one-line launcher script.
function makeSteps(trace, spec) {
  return spec
    .map(([name, exitCode], index) => {
      const launcher = join(FIXTURES, `step-${name}-${exitCode}-${index}.mjs`);
      writeFileSync(
        launcher,
        `process.argv.splice(2, 0, ${JSON.stringify(trace)}, ${JSON.stringify(name)}, ${JSON.stringify(String(exitCode))});\nawait import(${JSON.stringify(STEP)});\n`,
      );
      return launcher;
    })
    .join(",");
}

function run(steps, stdin = '{"tool_input":{"file_path":"x.ts"}}') {
  return spawnSync(process.execPath, [SCRIPT], {
    input: stdin,
    encoding: "utf8",
    timeout: 150_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, MW_POST_WRITE_STEPS: steps },
  });
}

function readTrace(trace) {
  return readFileSync(trace, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("steps run serialized in order; only the first receives stdin; green → exit 0", () => {
  const trace = join(makeTempDir("post-write-root-"), "trace.log");
  const stdin = '{"tool_input":{"file_path":"probe.ts"}}';
  const result = run(
    makeSteps(trace, [
      ["format", 0],
      ["second", 0],
    ]),
    stdin,
  );
  assert.equal(result.status, 0, result.stderr);
  const entries = readTrace(trace);
  assert.deepEqual(
    entries.map((entry) => entry.name),
    ["format", "second"],
    "the first step must complete before the second starts",
  );
  assert.equal(entries[0].stdin, stdin, "the hook payload reaches the first step");
  assert.equal(entries[1].stdin, "", "later steps get no payload");
});

test("a failing step → exit 2 with its stderr forwarded, later steps still run", () => {
  const trace = join(makeTempDir("post-write-root-"), "trace.log");
  const result = run(
    makeSteps(trace, [
      ["format", 2],
      ["second", 0],
    ]),
  );
  assert.equal(result.status, 2, "a step failure must be model-visible");
  assert.match(result.stderr, /format went wrong/);
  assert.deepEqual(
    readTrace(trace).map((entry) => entry.name),
    ["format", "second"],
    "one step's failure must not hide the other step's result",
  );
});

test("a 2 MiB payload reaches the first step whole", () => {
  const trace = join(makeTempDir("post-write-root-"), "trace.log");
  const stdin = JSON.stringify({
    tool_input: { file_path: "x.ts", content: "é".repeat(1024 * 1024) },
  });
  assert.ok(Buffer.byteLength(stdin) > 2 * 1024 * 1024);
  const result = run(
    makeSteps(trace, [
      ["format", 0],
      ["second", 0],
    ]),
    stdin,
  );
  assert.equal(result.status, 0, result.stderr);
  const entries = readTrace(trace);
  assert.equal(entries[0].stdin, stdin);
  assert.equal(entries[1].stdin, "");
});

test("the script hands no step an `input`: the first step inherits stdin", () => {
  // The same reading the standing walk makes (sync-child-timeouts.test.mjs),
  // pinned on this file by name: a buffered payload handed on through `input`
  // is a pipe this script would have to wait on, with no honest timeout to
  // give it — the formatter step may install dependencies.
  const calls = syncChildCalls(
    "harness/.apm/hooks/scripts/post-write.mjs",
    readFileSync(SCRIPT, "utf8"),
  );
  assert.deepEqual(
    calls.map(({ name, input, opaque }) => ({ name, input, opaque })),
    [{ name: "spawnSync", input: false, opaque: false }],
  );
});
