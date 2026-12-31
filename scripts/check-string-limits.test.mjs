// Acceptance tests for check-string-limits.mjs (ADR-0153): unbounded
// boundary zod-string detection, the bound forms (`.max`/`.length`, chained
// across lines), the `// unbounded-string: <reason>` escape (reason
// mandatory, same or previous line), the scope rules (boundary roots only,
// test files and testing/ skipped), the shrink-only count baseline, and the
// CLI's exit-code contract (driven end-to-end via the MW_STRINGS_CHECK_ROOT
// fixture seam) plus the real tree's green sweep against the committed
// baseline.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { UNREADABLE_SHAPES, neutralizeNonCode } from "./js-source-view.mjs";

const SCRIPT = fileURLToPath(new URL("./check-string-limits.mjs", import.meta.url));
const REPO_ROOT = join(dirname(SCRIPT), "..");
const { BOUNDARY_ROOTS, SWEPT_EXTENSION_RE, runCheck, scanSource, statementHasBound } =
  await import("./check-string-limits.mjs");

/**
 * Every fixture below is a boundary-root TypeScript file, so it is read as one.
 * The path is not decoration — the shared view picks the language off the
 * extension and refuses a path it cannot place.
 */
const FIXTURE_PATH = "packages/schema/src/fixture.ts";
const scan = (text, path = FIXTURE_PATH) => scanSource(text, path);

/** A ledger row read as a literal, so the pin below matches its exact words. */
const escapeForRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Build a fixture repo root with the boundary layout plus a scripts/ dir. */
function fixtureRoot(files = {}) {
  const root = mkdtempSync(join(tmpdir(), "strings-check-"));
  mkdirSync(join(root, "packages/schema/src"), { recursive: true });
  mkdirSync(join(root, "packages/mcp/src"), { recursive: true });
  mkdirSync(join(root, "apps/web/app"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), body);
  }
  return root;
}

function baselineOf(root) {
  return JSON.parse(readFileSync(join(root, "scripts/string-limits-baseline.json"), "utf8"));
}

// --- detection --------------------------------------------------------------

test("an unbounded z.string() in a boundary file is a violation with its line", () => {
  const root = fixtureRoot({
    "packages/schema/src/thing.ts": 'import { z } from "zod";\nconst a = z.string();\n',
  });
  const { violations } = runCheck(root);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].file, "packages/schema/src/thing.ts");
  assert.deepEqual(violations[0].lines, [2]);
  rmSync(root, { recursive: true, force: true });
});

test("z.email() and z.url() are swept exactly like z.string()", () => {
  const root = fixtureRoot({
    "packages/mcp/src/tool.ts": "const a = z.email();\nconst b = z.url();\n",
  });
  const { violations } = runCheck(root);
  assert.deepEqual(violations[0]?.lines, [1, 2]);
  rmSync(root, { recursive: true, force: true });
});

test(".max() and .length() bound the literal, including across chained lines", () => {
  const clean = [
    "const a = z.string().max(10);",
    "const b = z.string().min(1).max(EMAIL_MAX_LENGTH).describe('x');",
    "const c = z.string().length(3);",
    "const d = z",
    "  .string()",
    "  .trim()",
    "  .max(2_000)",
    "  .optional();",
    "const e = z.array(z.string().max(5)).optional();",
  ].join("\n");
  assert.deepEqual(scan(clean), []);
});

test("a NEIGHBOUR field's .max never vouches for an unbounded literal", () => {
  const text = [
    "const shape = {",
    "  first: z.string(),",
    "  second: z.string().max(10),",
    "};",
  ].join("\n");
  assert.deepEqual(scan(text), [2]);
});

test("a .max inside a nested call's arguments does not count as a bound", () => {
  assert.deepEqual(scan("const a = z.string().describe(other.max(3));"), [1]);
  assert.deepEqual(scan("const a = z.string().refine((v) => v.max(3));"), [1]);
});

test("a .max that only APPEARS in a comment or string never vouches for a literal", () => {
  assert.deepEqual(scan("const a = z.string() /* .max(10) should add */;"), [1]);
  assert.deepEqual(scan("const a = z.string(); // TODO .max(10)"), [1]);
  assert.deepEqual(scan('const a = z.string().describe("use .max(10) here");'), [1]);
  assert.deepEqual(scan("const a = z.string().describe(`cap: .max(10)`);"), [1]);
});

test("a commented-out z.string() is not flagged, and neutralization keeps offsets", () => {
  assert.deepEqual(scan("// const a = z.string();\n/* z.string() */\n"), []);
  const text = 'const a = "z.string()";\nconst b = z.string();\n';
  assert.deepEqual(scan(text), [2]);
  const view = neutralizeNonCode(text, { path: FIXTURE_PATH });
  assert.equal(view.length, text.length);
  assert.equal(view.split("\n").length, text.split("\n").length);
});

test("statementHasBound stops at the enclosing bracket close", () => {
  assert.equal(statementHasBound("f(z.string()); target.max(5);", "f(z.string()".length), false);
});

// --- the annotation escape --------------------------------------------------

test("`// unbounded-string: <reason>` exempts on the same or the previous line — reason mandatory", () => {
  const sameLine = "const a = z.string(); // unbounded-string: regex bounds it\n";
  const previousLine =
    "// unbounded-string: opaque token, storage owns the length\nconst a = z.string();\n";
  const noReason = "const a = z.string(); // unbounded-string:\n";
  const twoLinesUp = "// unbounded-string: too far away\nconst pad = 1;\nconst a = z.string();\n";
  assert.deepEqual(scan(sameLine), []);
  assert.deepEqual(scan(previousLine), []);
  assert.deepEqual(scan(noReason), [1]);
  assert.deepEqual(scan(twoLinesUp), [3]);
});

test("the escape needs a REAL comment — a literal, jsx prose and a shebang never exempt", () => {
  const inDescribe = 'const a = z.string().describe("unbounded-string: not an escape");\n';
  const inPreviousLineString =
    'const note = "unbounded-string: not an escape";\nconst a = z.string();\n';
  const inTemplate = "const a = z.string().describe(`unbounded-string: not an escape`);\n";
  const inBlockComment = "/* unbounded-string: wrong comment form */\nconst a = z.string();\n";
  const inRegex = "const r = /\\/\\/ unbounded-string: nope/;\nconst a = z.string();\n";
  assert.deepEqual(scan(inDescribe), [1]);
  assert.deepEqual(scan(inPreviousLineString), [2]);
  assert.deepEqual(scan(inTemplate), [1]);
  assert.deepEqual(scan(inBlockComment), [2]);
  assert.deepEqual(scan(inRegex), [2]);
  // The comment view keeps block comments. The matcher still needs the
  // `//` inside the block, which the bare marker above lacks.
  assert.deepEqual(scan("/* // unbounded-string: a real comment */\nconst a = z.string();\n"), []);
  // The fifth shape — the marker as BARE text in a statement position — is not
  // expressible in JavaScript: `unbounded-string:` is not an identifier, so it
  // is not a label either. The hand-written reader scanned it anyway and
  // answered `[1]`; the parser refuses it, which is the stronger answer and the
  // one this sweep now gives for anything it cannot read.
  assert.throws(
    () => scan("const a = z.string(); unbounded-string: not a comment\n"),
    /is not syntactically valid/,
  );
});

test("jsx prose and a shebang cannot forge the escape, and the same text in a comment can", () => {
  // Where the marker IS expressible outside a comment. Both regions are copied
  // VERBATIM into the code view — correctly, they are not literals — and the
  // escape view used to be the code view plus its comments, so both read to the
  // line matcher exactly as a comment does. Measured on `origin/main`: with
  // these two planted as real files under `apps/web/app`, the gate exited 0 and
  // printed `strings:check ok`.
  //
  // `apps/web/app` is a boundary root full of `.tsx`, which is the only
  // jsx-capable extension `SWEPT_EXTENSION_RE` reads, so the jsx arm is the
  // live shape rather than an exotic one. The shebang arm needs no jsx at all
  // and is reachable from every root and every swept extension.
  const jsx = "export const C = () => <p>// unbounded-string: spoof</p>;\nconst a = z.string();\n";
  const shebang = "#!/usr/bin/env node // unbounded-string: spoof\nconst a = z.string();\n";
  assert.deepEqual(scan(jsx, "apps/web/app/f.tsx"), [2]);
  assert.deepEqual(scan(shebang), [2]);
  // Non-vacuity in the direction that matters. The fixtures are one word away
  // from a genuine escape, so the reds above are about WHERE the marker sits
  // and not about the sweep having stopped honouring escapes at all — which is
  // the loud way this repair could fail, and the way the next arm would catch.
  assert.deepEqual(scan("// unbounded-string: a real comment\nconst a = z.string();\n"), []);
  // And the literals under the forgeries are real: strip the marker and the
  // same two files report the same two lines, so the reds are not the fixtures
  // failing to parse.
  assert.deepEqual(
    scan(jsx.replace("// unbounded-string: spoof", "spoof"), "apps/web/app/f.tsx"),
    [2],
  );
  assert.deepEqual(scan(shebang.replace(" // unbounded-string: spoof", "")), [2]);
});

// --- scope ------------------------------------------------------------------

test("test files, testing/ scaffolding, and non-boundary roots are not scanned", () => {
  const unbounded = "const a = z.string();\n";
  const root = fixtureRoot({
    "packages/schema/src/thing.test.ts": unbounded,
    "packages/schema/src/thing.spec.tsx": unbounded,
    "packages/db/src/testing/harness.ts": unbounded,
    "packages/schema/src/testing/fixtures.ts": unbounded,
    "packages/connectors/src/thing.ts": unbounded,
    "apps/docs/app/page.ts": unbounded,
  });
  const { violations, perFile } = runCheck(root);
  assert.deepEqual(violations, []);
  assert.equal(perFile.size, 0);
  rmSync(root, { recursive: true, force: true });
});

// --- the shrink-only baseline ratchet ---------------------------------------

test("debt at the budget passes; one literal past the budget fails only that file", () => {
  const files = {
    "packages/schema/src/debt.ts": "const a = z.string();\nconst b = z.string();\n",
    "scripts/string-limits-baseline.json": '{ "packages/schema/src/debt.ts": 2 }\n',
  };
  const atBudget = fixtureRoot(files);
  assert.deepEqual(runCheck(atBudget).violations, []);
  rmSync(atBudget, { recursive: true, force: true });

  const overBudget = fixtureRoot({
    ...files,
    "packages/schema/src/debt.ts":
      "const a = z.string();\nconst b = z.string();\nconst c = z.string();\n",
  });
  const { violations } = runCheck(overBudget);
  assert.equal(violations.length, 1);
  assert.equal(violations[0].count, 3);
  assert.equal(violations[0].budget, 2);
  rmSync(overBudget, { recursive: true, force: true });
});

test("--update-baseline shrinks existing entries, drops zeroed files, never adds or grows", () => {
  const root = fixtureRoot({
    "packages/schema/src/shrunk.ts": "const a = z.string();\n",
    "packages/schema/src/paid.ts": "const a = z.string().max(5);\n",
    "packages/schema/src/fresh.ts": "const a = z.string();\n",
    "scripts/string-limits-baseline.json":
      '{ "packages/schema/src/shrunk.ts": 5, "packages/schema/src/paid.ts": 2 }\n',
  });
  const { violations, baselineUpdated } = runCheck(root, { updateBaseline: true });
  assert.equal(baselineUpdated, true);
  // fresh.ts is NOT in the baseline: it stays a violation even while updating.
  assert.deepEqual(
    violations.map((violation) => violation.file),
    ["packages/schema/src/fresh.ts"],
  );
  assert.deepEqual(baselineOf(root), { "packages/schema/src/shrunk.ts": 1 });
  rmSync(root, { recursive: true, force: true });
});

test("bootstrap (--update-baseline with no baseline yet) measures the debt instead of judging it", () => {
  const root = fixtureRoot({
    "packages/schema/src/debt.ts": "const a = z.string();\nconst b = z.string();\n",
  });
  const { violations } = runCheck(root, { updateBaseline: true });
  assert.deepEqual(violations, []);
  assert.deepEqual(baselineOf(root), { "packages/schema/src/debt.ts": 2 });
  rmSync(root, { recursive: true, force: true });
});

// --- the CLI's exit-code contract -------------------------------------------

function runCli(root, args = []) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, MW_STRINGS_CHECK_ROOT: root, GITHUB_ACTIONS: "" },
    encoding: "utf8",
  });
}

test("CLI: violations exit 1 naming file:lines; a clean tree exits 0", () => {
  const dirty = fixtureRoot({ "packages/schema/src/thing.ts": "const a = z.string();\n" });
  const failed = runCli(dirty);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /packages\/schema\/src\/thing\.ts:1/);
  assert.match(failed.stderr, /unbounded-string/);
  rmSync(dirty, { recursive: true, force: true });

  const clean = fixtureRoot({ "packages/schema/src/thing.ts": "const a = z.string().max(5);\n" });
  const passed = runCli(clean);
  assert.equal(passed.status, 0);
  assert.match(passed.stdout, /strings:check ok/);
  rmSync(clean, { recursive: true, force: true });
});

test("CLI: an unknown argument exits 2", () => {
  const root = fixtureRoot({});
  const result = runCli(root, ["--frobnicate"]);
  assert.equal(result.status, 2);
  rmSync(root, { recursive: true, force: true });
});

// --- live-tree tolerance ----------------------------------------------------

test("a file that vanishes between enumeration and read is a skip, not a crash", () => {
  const root = fixtureRoot({
    "packages/schema/src/real.ts": 'import { z } from "zod";\nconst a = z.string();\n',
  });
  // A dangling symlink is the deterministic stand-in for the race: it appears
  // in readdir but ENOENTs on stat/read — exactly like a sibling test's
  // on-tree fixture deleted after enumeration.
  symlinkSync(
    join(root, "packages/schema/src/gone.ts"),
    join(root, "packages/schema/src/vanished.ts"),
  );
  const { violations } = runCheck(root);
  assert.deepEqual(
    violations.map((v) => v.file),
    ["packages/schema/src/real.ts"],
  );
  rmSync(root, { recursive: true, force: true });
});

// --- the shared refusal ledger ----------------------------------------------

test("every row of the SHARED refusal ledger is refused on THIS lane too", () => {
  // ADR-0197: every sweep reading source through `js-source-view.mjs` shares
  // one refusal ledger, pinned by identity once in that module's own suite, and
  // this file witnesses each row through its own entry point.
  //
  // Row 2 is driven through the READER, not through the helper: witnessing it
  // on `parseDiagnosticsOf` alone was measured leaving a hole, where a
  // `parseSource` that bypassed the refusal kept all three lanes at exit 0.
  //
  // Row 3 is MDX's own grammar refusing the text (ADR-0206). This sweep never
  // meets a `.mdx` in the tree — `SWEPT_EXTENSION_RE` in
  // `scripts/check-string-limits.mjs` matches only `.ts`, `.tsx`, `.mts` and
  // `.cts` — and it witnesses the row anyway, because a row this lane cannot
  // turn red is a row the other lanes hold alone, which is the drift the union
  // forbids. The spelling is text MDX refuses and JavaScript ACCEPTS
  // (`{ const a = 1; }` is an ordinary block statement), so the syntax-error row
  // above cannot absorb it — an unterminated import here would be refused by
  // row 1 and witness nothing, measured on the sibling lane.
  const witnesses = [
    () => scan("const a = z.string();\n", "packages/schema/src/fixture.txt"),
    () => scan("const a = z.string(); const = ;\n"),
    () => neutralizeNonCode("const a = 1;\n", { path: FIXTURE_PATH, parse: () => ({}) }),
    () => neutralizeNonCode("{ const a = 1; }\n", { path: "packages/schema/src/fixture.mdx" }),
  ];
  assert.equal(
    witnesses.length,
    UNREADABLE_SHAPES.length,
    "each ledger row needs a witness on this lane — a row nobody runs is a refusal nobody makes",
  );
  for (const [index, witness] of witnesses.entries()) {
    assert.throws(witness, new RegExp(escapeForRegExp(UNREADABLE_SHAPES[index])), String(index));
  }

  // Not vacuous: a source this view CAN read comes back read, so "everything
  // throws" is not how the rows above go green.
  assert.deepEqual(scan("const a = z.string().max(5);\n"), []);
});

test("a boundary file the view refuses is a violation the baseline cannot absorb", () => {
  // The refusal has to reach the EXIT CODE, not just the reader. A file whose
  // ceilings nobody could check is the one case a shrink-only baseline must
  // never be able to record — otherwise `--update-baseline` launders it.
  const root = fixtureRoot({
    "packages/schema/src/broken.ts": "const a = z.string(; \n",
    "packages/schema/src/fine.ts": "const b = z.string().max(5);\n",
  });
  const { violations, refusals, perFile } = runCheck(root, { updateBaseline: true });
  assert.deepEqual(
    refusals.map((refusal) => refusal.file),
    ["packages/schema/src/broken.ts"],
  );
  assert.ok(violations.some((violation) => violation.file === "packages/schema/src/broken.ts"));
  assert.equal(perFile.has("packages/schema/src/broken.ts"), false, "a refusal was budgeted");
  assert.deepEqual(baselineOf(root), {});
  const failed = runCli(root);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /broken\.ts:1 — .*not syntactically valid/);
  rmSync(root, { recursive: true, force: true });
});

function assertSweepScope(filesPerRoot) {
  assert.deepEqual(BOUNDARY_ROOTS, [
    "packages/schema/src",
    "packages/mcp/src",
    "packages/agent/src",
    "packages/jobs/src",
    "apps/web/app",
  ]);
  for (const root of BOUNDARY_ROOTS) {
    assert.ok((filesPerRoot.get(root) ?? []).length > 0, `${root} judged no files`);
  }
}

function isJudgedPath(path) {
  return (
    SWEPT_EXTENSION_RE.test(path) &&
    !path.endsWith(".d.ts") &&
    !/(?:^|\/)[^/]*\.(?:test|spec)\./.test(path) &&
    !/(?:^|\/)(?:node_modules|testing|dist)\//.test(path)
  );
}

function assertBaselineReflectsRealDebt(perFile) {
  const baseline = baselineOf(REPO_ROOT);
  for (const [file, budget] of Object.entries(baseline)) {
    assert.equal(typeof budget, "number");
    assert.ok(budget > 0, `${file} has a zero budget — refresh the baseline`);
    assert.ok((perFile.get(file)?.length ?? 0) <= budget, `${file} exceeds its baseline budget`);
    // And the sweep still FINDS it. `<= budget` is satisfied by a file the
    // sweep stopped looking at, which is how skipping a root's findings stayed
    // green while the enumeration counts held (measured). The baselined files
    // span all five roots, so this binds every one of them. A file whose last
    // unbounded literal is genuinely paid off leaves the baseline via
    // `--update-baseline`, the shrink-only ratchet already in place.
    assert.ok(perFile.has(file), `${file} is on the baseline but the sweep no longer finds it`);
  }
}

// --- the real tree ----------------------------------------------------------

test("the real repo sweeps green against its committed baseline, and scanned real files", () => {
  const { perFile, violations, filesPerRoot, extensionsRead, literalsFound } = runCheck(REPO_ROOT);
  assert.deepEqual(violations, []);
  // `violations == []` is a verdict an EMPTY sweep passes just as happily, so
  // the scope is pinned rather than assumed. Measured: misspelling one entry of
  // `BOUNDARY_ROOTS` left the CLI at exit 0 reporting `existing debt 0` — the
  // shape below is what turns that red.
  assertSweepScope(filesPerRoot);
  // The extension filter is a scoping list too, so it is pinned by its exact
  // value: narrowing it to drop `.mts`/`.cts` was measured green on all three
  // lanes, because the report of what was read used to be derived from this
  // very regex.
  assert.equal(SWEPT_EXTENSION_RE.source, "\\.(?:tsx|mts|cts|ts)$");
  // The two extensions that exist today each contributed. Deliberately not a
  // full identity pin: a subset check does not go red on the day somebody adds
  // the tree's first `.mts` boundary file, which is not a defect. What actually
  // binds the filter is the recount below — this pair is the cheap first read.
  for (const extension of [".ts", ".tsx"]) {
    assert.ok(extensionsRead.has(extension), `${extension} contributed no files`);
  }
  // And an INDEPENDENT recount of the JUDGED set, because every number above is
  // produced by the loop it is meant to vouch for: inflating the counter,
  // skipping a directory small enough to stay under a floor, and skipping a
  // whole root's scan were each measured green. `git ls-files` is the second
  // instrument and it fails differently — a divergence means one of the two
  // walks is wrong, not that a count moved. Compared as PATHS, so the failure
  // names the file instead of a number.
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ...BOUNDARY_ROOTS], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((path) => path !== "");
  const expected = tracked.filter((path) => isJudgedPath(path));
  const judged = [...filesPerRoot.values()].flat();
  assert.equal(new Set(judged).size, judged.length, "a file was judged twice");
  // Restricted to TRACKED paths on the sweep's side: the walk reads the disk
  // and `git ls-files` reads the index, so an untracked scratch file under a
  // boundary root is drift rather than a defect. A tracked file the sweep did
  // NOT judge is the failure this exists for, and it is named.
  const trackedSet = new Set(tracked);
  assert.deepEqual(
    judged.filter((path) => trackedSet.has(path)).sort(),
    [...expected].sort(),
    "the sweep and `git ls-files` disagree about which boundary files were judged",
  );
  const swept = judged.length;
  // A sweep found 707 files and 423 Zod literals. The lower bounds leave
  // room for files to come and go.
  assert.ok(swept > 600, `the sweep read only ${swept} boundary files`);
  assert.ok(literalsFound > 350, `the sweep saw only ${literalsFound} boundary zod literals`);
  assertBaselineReflectsRealDebt(perFile);
});
