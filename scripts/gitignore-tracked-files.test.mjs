// Git still tracks an ignored file even when search tools stop seeing it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function git(args, { input } = {}) {
  const result = spawnSync("git", args, {
    cwd: REPO_ROOT,
    input,
    encoding: "utf8",
    timeout: 150_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

/** Every tracked path, repo-relative. */
function trackedFiles() {
  const result = git(["ls-files", "-z"]);
  assert.equal(result.status, 0, `git ls-files failed: ${result.stderr}`);
  return result.stdout.split("\0").filter(Boolean);
}

/**
 * The ignore rule that DECIDES each of `paths`, as `{ source, line, pattern,
 * path }`. Paths no rule mentions are simply absent, which `check-ignore`
 * reports with exit status 1 — a normal answer here, not a failure.
 *
 * `--no-index` is what makes the question askable at all: without it
 * `check-ignore` refuses to judge a tracked path. `-z` keeps the four fields
 * NUL-separated so a path containing a colon cannot be mis-split.
 */
function decisiveRules(paths) {
  const result = git(
    ["-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index", "-v", "-z", "--stdin"],
    { input: `${paths.join("\0")}\0` },
  );
  assert.ok(
    result.status === 0 || result.status === 1,
    `git check-ignore failed (${result.status}): ${result.stderr}`,
  );
  const fields = result.stdout.split("\0");
  const rows = [];
  for (let i = 0; i + 3 < fields.length; i += 4) {
    rows.push({
      source: fields[i],
      line: fields[i + 1],
      pattern: fields[i + 2],
      path: fields[i + 3],
    });
  }
  return rows;
}

/**
 * True when the deciding rule IGNORES the path. `check-ignore -v` reports the
 * LAST matching rule, so a negation in that slot means the file is re-included
 * — the opposite of ignored. Reading a `!` row as an ignore is precisely the
 * misreading this guard exists to prevent, so the distinction is a function
 * with its own test below, not an inline condition.
 */
const rowIgnores = (row) => !row.pattern.startsWith("!");

/**
 * True for a rule that came from a tracked `.gitignore`, at any depth. The root
 * file reports as `.gitignore`; a nested one reports as its repo-relative path.
 * `.git/info/exclude` reports as an absolute path and so is excluded.
 */
const fromGitignore = (row) => row.source === ".gitignore" || row.source.endsWith("/.gitignore");

test("no tracked file is ignored by a .gitignore rule", () => {
  const tracked = trackedFiles();
  // A broken enumeration would pass vacuously: pin the scope, not just the
  // result. Measured 4,565 tracked files when this guard merged.
  assert.ok(tracked.length > 4000, `only ${tracked.length} tracked files enumerated`);

  const offenders = decisiveRules(tracked)
    .filter(fromGitignore)
    .filter(rowIgnores)
    .map((row) => `${row.path} (ignored by ${row.source}:${row.line} ${row.pattern})`);
  assert.deepEqual(offenders, []);
});

test("the .gitignore rules that must keep biting still do", () => {
  // The other half of the anti-vacuity pin: prove the query returns ignores at
  // all, and that shrinking the root `.gitignore` did not cost the build-output
  // rules. The last three probes are owned by NESTED `.gitignore` files, so this
  // also pins that `fromGitignore` really admits them — without it the
  // assertion above would narrow to the root file unnoticed.
  const outputs = [
    "node_modules/pkg/index.js",
    "dist/index.js",
    "build/index.js",
    ".next/build-manifest.json",
    "out/index.html",
    ".turbo/daemon/log",
    "coverage/lcov.info",
    "apps/web/dist/assets/app.js",
    "packages/db/dist/index.d.ts",
    "apps/web/build/server/index.js",
    "apps/web-e2e/tests/vrt/__screenshots__/page-home-darwin.png",
    "apps/docs/mcp-tools.json",
  ];
  const decided = new Map(
    decisiveRules(outputs)
      .filter((row) => fromGitignore(row) && rowIgnores(row))
      .map((row) => [row.path, row.source]),
  );
  assert.deepEqual(
    outputs.filter((path) => !decided.has(path)),
    [],
    "a build-output path stopped being ignored by a .gitignore",
  );
  // Distinct sources, so a single file cannot satisfy every probe.
  assert.ok(
    new Set(decided.values()).size >= 4,
    `expected root + nested .gitignore sources, saw ${[...new Set(decided.values())].join(", ")}`,
  );
});

test("a negation row is not read as an ignore", () => {
  assert.equal(rowIgnores({ pattern: "lib/" }), true);
  assert.equal(rowIgnores({ pattern: "node_modules/" }), true);
  assert.equal(rowIgnores({ pattern: "!apps/web/app/lib/**" }), false);
  assert.equal(rowIgnores({ pattern: "!apps/docs/lib/" }), false);
});
