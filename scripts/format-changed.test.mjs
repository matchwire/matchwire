import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { writeDepsMarker } from "../packages/harness/src/deps-marker.mjs";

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
const SCRIPT = join(SCRIPTS_DIR, "format-changed.mjs");
// The hooks' one declaration: apm writes it into .claude/settings.json and
// .codex/hooks.json, and `pnpm agents:check` holds those equal to it.
const HOOKS_JSON = join(SCRIPTS_DIR, "..", "hooks.json");

const FIXTURES = makeTempDir("format-changed-fixtures-");
const FAKE = join(FIXTURES, "fake-formatter.mjs");
writeFileSync(
  FAKE,
  `import { appendFileSync } from "node:fs";
const [traceFile, exitCode, mode, ...files] = process.argv.slice(2);
appendFileSync(traceFile, files.join(" ") + "\\n");
if (mode === "ignored") process.stdout.write("No files were processed in the specified paths.");
else if (Number(exitCode) !== 0) process.stdout.write("syntax error at line 3");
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

function makeRoot({ withDeps = true } = {}) {
  const root = makeTempDir("format-changed-root-");
  if (withDeps) {
    // known-good marker for this checkout — the bootstrap is a no-op
    // (digest semantics live in ensure-deps.test.mjs)
    mkdirSync(join(root, "node_modules"));
    writeDepsMarker(root);
  }
  return { root, trace: join(root, "trace.log") };
}

function run(
  root,
  { filePath, exitCode = 0, mode = "ok", trace, stdin, installExit = 1, seam = true },
) {
  const { CLAUDE_PROJECT_DIR: _stripped, ...baseEnv } = process.env;
  return spawnSync(process.execPath, [SCRIPT], {
    input:
      stdin ??
      JSON.stringify({ hook_event_name: "PostToolUse", tool_input: { file_path: filePath } }),
    encoding: "utf8",
    timeout: 150_000,
    cwd: root,
    env: {
      ...baseEnv,
      CLAUDE_PROJECT_DIR: root,
      // `seam: false` leaves MW_FORMAT_CMD unset, so the config's rows run.
      ...(seam
        ? { MW_FORMAT_CMD: `${process.execPath} ${FAKE} ${trace} ${exitCode} ${mode}` }
        : {}),
      MW_ENSURE_DEPS_INSTALL_CMD: `${process.execPath} ${FAKE} ${trace}-install ${installExit} ok`,
    },
  });
}

function readTrace(trace) {
  return existsSync(trace) ? readFileSync(trace, "utf8").split("\n").filter(Boolean) : [];
}

test("the edited file — and only it — is passed to the formatter, exit 0", () => {
  const { root, trace } = makeRoot();
  writeFileSync(join(root, "edited.ts"), "x");
  writeFileSync(join(root, "unrelated-dirty.ts"), "y");
  const result = run(root, { filePath: "edited.ts", trace });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readTrace(trace), [join(root, "edited.ts")]);
});

function runApplyPatchPayload(root, trace, patch) {
  const result = run(root, {
    trace,
    stdin: JSON.stringify({
      hook_event_name: "PostToolUse",
      cwd: root,
      tool_name: "apply_patch",
      tool_input: { input: patch },
    }),
  });
  assert.equal(result.status, 0, result.stderr);
}

test("Codex apply_patch payload → the Update/Add File paths are formatted (fixture)", () => {
  const { root, trace } = makeRoot();
  writeFileSync(join(root, "probe.ts"), "const probe={a:1}");
  writeFileSync(join(root, "added.ts"), "x");
  const patch = [
    "*** Begin Patch",
    "*** Update File: probe.ts",
    "@@",
    "-const probe={a:1}",
    "+const probe = { a: 1 };",
    "*** Add File: added.ts",
    "+x",
    "*** End Patch",
  ].join("\n");
  runApplyPatchPayload(root, trace, patch);
  assert.deepEqual(readTrace(trace), [join(root, "probe.ts"), join(root, "added.ts")]);
});

test("Codex apply_patch rename (Update File + Move to) → the DESTINATION is formatted (fixture)", () => {
  const { root, trace } = makeRoot();
  // hook time: the old path is already gone, the content lives at the new one
  writeFileSync(join(root, "moved.ts"), "const moved={a:1}");
  const patch = [
    "*** Begin Patch",
    "*** Update File: probe.ts",
    "*** Move to: moved.ts",
    "@@",
    "-const probe={a:1}",
    "+const moved={a:1}",
    "*** End Patch",
  ].join("\n");
  runApplyPatchPayload(root, trace, patch);
  assert.deepEqual(
    readTrace(trace),
    [join(root, "moved.ts")],
    "the rename destination must be formatted; the vanished old path is skipped",
  );
});

test("no derivable file in the payload → stated skip, exit 0, formatter never runs", () => {
  const { root, trace } = makeRoot();
  const result = run(root, { trace, stdin: JSON.stringify({ hook_event_name: "PostToolUse" }) });
  assert.equal(result.status, 0);
  assert.match(result.stderr, /no edited file/);
  assert.deepEqual(readTrace(trace), []);
});

test("the bootstrap runs BEFORE payload parsing: missing deps + failing install → exit 2 even with no file path", () => {
  const { root, trace } = makeRoot({ withDeps: false });
  const result = run(root, {
    trace,
    stdin: JSON.stringify({ hook_event_name: "PostToolUse" }),
    installExit: 1,
  });
  assert.equal(result.status, 2, "a failed bootstrap must be model-visible, not a silent skip");
  assert.match(result.stderr, /dependency bootstrap failed/);
  assert.deepEqual(readTrace(trace), [], "the formatter must not run without dependencies");
});

test("missing deps + succeeding install → bootstrap completes, then the edited file is formatted", () => {
  const { root, trace } = makeRoot({ withDeps: false });
  writeFileSync(join(root, "edited.ts"), "x");
  const result = run(root, { filePath: "edited.ts", trace, installExit: 0 });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(`${trace}-install`), "the install ran first");
  assert.deepEqual(readTrace(trace), [join(root, "edited.ts")]);
});

test("a path outside the checkout → stated skip, exit 0", () => {
  const { root, trace } = makeRoot();
  const outside = join(makeTempDir("format-changed-outside-"), "f.ts");
  writeFileSync(outside, "x");
  const result = run(root, { filePath: outside, trace });
  assert.equal(result.status, 0);
  assert.match(result.stderr, /outside/);
  assert.deepEqual(readTrace(trace), []);
});

test("a deleted file → exit 0, formatter never runs", () => {
  const { root, trace } = makeRoot();
  const result = run(root, { filePath: "gone.ts", trace });
  assert.equal(result.status, 0);
  assert.deepEqual(readTrace(trace), []);
});

test("formatter failure → exit 2 with the command and its output on stderr (model-visible)", () => {
  const { root, trace } = makeRoot();
  writeFileSync(join(root, "broken.ts"), "x");
  const result = run(root, { filePath: "broken.ts", exitCode: 1, trace });
  assert.equal(result.status, 2, "a formatter failure must be fed back, never swallowed");
  assert.match(result.stderr, /failed on/);
  assert.match(result.stderr, /syntax error at line 3/);
});

test("a config-ignored path (biome: No files were processed) → stated skip, exit 0", () => {
  const { root, trace } = makeRoot();
  writeFileSync(join(root, "ignored.gen.ts"), "x");
  const result = run(root, { filePath: "ignored.gen.ts", exitCode: 1, mode: "ignored", trace });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /ignored by the formatter config/);
});

test("hooks.json wires the single serialized post-write hook (one PostToolUse entry, no parallel hooks)", () => {
  const settings = JSON.parse(readFileSync(HOOKS_JSON, "utf8"));
  const commands = Object.values(settings.hooks ?? {}).flatMap((entries) =>
    entries.flatMap((entry) =>
      (entry.hooks ?? []).filter((hook) => hook.type === "command").map((hook) => hook.command),
    ),
  );
  assert.ok(commands.includes("node ./scripts/post-write.mjs"));
  assert.ok(commands.includes("node ./scripts/ensure-deps.mjs"));
  const postToolUse = settings.hooks.PostToolUse.flatMap((entry) => entry.hooks ?? []);
  assert.equal(postToolUse.length, 1, "PostToolUse must be one serialized entry point (no race)");
});

test("a harness.config.mjs the reader rejects → exit 2 naming the file and the key; nothing formatted", () => {
  const { root, trace } = makeRoot();
  writeFileSync(join(root, "harness.config.mjs"), 'export default { install: "pnpm install" };\n');
  writeFileSync(join(root, "edited.ts"), "x");
  const result = run(root, { filePath: "edited.ts", trace });
  assert.equal(result.status, 2, "a config error is model-visible, like a formatter failure");
  assert.match(
    result.stderr,
    /^format-changed: harness\.config\.mjs: unknown key install \(known: /,
  );
  assert.deepEqual(readTrace(trace), [], "the formatter never ran");
});

test("the config's table — the first row whose extensions hold the file's, else the row without extensions", () => {
  const { root, trace } = makeRoot();
  const tofu = `${process.execPath} ${FAKE} ${trace}-tofu 0 ok`;
  const rest = `${process.execPath} ${FAKE} ${trace}-rest 0 ok`;
  writeConfig(root, { formatters: [{ extensions: ["tf"], command: tofu }, { command: rest }] });
  for (const name of ["main.tf", "edited.ts", "UPPER.TF"]) writeFileSync(join(root, name), "x");
  for (const name of ["main.tf", "edited.ts", "UPPER.TF"]) {
    const result = run(root, { filePath: name, trace, seam: false });
    assert.equal(result.status, 0, result.stderr);
  }
  // The extension is matched lower-cased, so `.TF` is the tofu row's too.
  assert.deepEqual(readTrace(`${trace}-tofu`), [join(root, "main.tf"), join(root, "UPPER.TF")]);
  assert.deepEqual(readTrace(`${trace}-rest`), [join(root, "edited.ts")]);
  assert.deepEqual(readTrace(trace), [], "the seam was not set");
});

test("a file no row takes is a stated skip, exit 0, and no formatter runs", () => {
  const { root, trace } = makeRoot();
  writeConfig(root, {
    formatters: [{ extensions: ["tf"], command: `${process.execPath} ${FAKE} ${trace}-tofu 0 ok` }],
  });
  writeFileSync(join(root, "edited.ts"), "x");
  writeFileSync(join(root, "Makefile"), "x");
  const typed = run(root, { filePath: "edited.ts", trace, seam: false });
  assert.equal(typed.status, 0, typed.stderr);
  assert.match(
    typed.stderr,
    /^format-changed: no formatter for \.ts in the config — .*edited\.ts skipped\.$/m,
  );
  const bare = run(root, { filePath: "Makefile", trace, seam: false });
  assert.equal(bare.status, 0, bare.stderr);
  assert.match(bare.stderr, /no formatter for a file without an extension in the config/);
  assert.deepEqual(readTrace(`${trace}-tofu`), []);
});

test("`launcher` goes in front of the formatter, and MW_FORMAT_CMD replaces it whole", () => {
  const { root, trace } = makeRoot();
  writeConfig(root, {
    launcher: `${process.execPath} ${LAUNCHER} ${trace}-launcher`,
    formatters: [{ command: "fmt --write" }],
  });
  writeFileSync(join(root, "edited.ts"), "x");
  const launched = run(root, { filePath: "edited.ts", trace, seam: false });
  assert.equal(launched.status, 0, launched.stderr);
  assert.deepEqual(readTrace(`${trace}-launcher`), [`fmt --write ${join(root, "edited.ts")}`]);
  const seamed = run(root, { filePath: "edited.ts", trace });
  assert.equal(seamed.status, 0, seamed.stderr);
  assert.deepEqual(readTrace(trace), [join(root, "edited.ts")], "the seam ran");
  assert.equal(readTrace(`${trace}-launcher`).length, 1, "the launcher did not run again");
});
