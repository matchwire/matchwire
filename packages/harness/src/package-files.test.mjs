// The package's shape, pinned by identity (ADR-0250): `files` ships dist/, the SAST rules
// (sast-rules/, which dist/sast.mjs reads beside it, ADR-0039) and the isolated update
// reader's image (update-reader/, which dist/update-reader.mjs builds, ADR-0209); `exports` lists only the modules
// somebody outside the package reads by name, each one a module of src/ under
// its own name (no test and no fixture — a basename ending in `-fixture` or
// `-fixtures` is a test helper, excluded from the build the same way), and a
// module with no entry is reached by a relative path inside the package; every
// `bin` is `mw-<basename>` of a module of src/;
// the packed manifest (`publishConfig`) carries the same keys pointing under
// dist/; a moved file left no copy in scripts/; and the names that never belong
// here — the hooks of the apm package and the public-only families — are absent,
// through a banned list that is a function over a directory and is audited by
// spelling against a planted temp directory (a planted stop-gate.cjs fires it,
// and so does one under a subdirectory: tsc emits every file under src/). The
// banned list is also the CENSUS of what stays in scripts/ and of the hook
// scripts under harness/.apm/hooks/scripts/, pinned in both directions over a
// standing walk: a module there on no line and a line naming no module are
// both red.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { repoRoot } from "./repo-root.mjs";

const SRC = dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = dirname(SRC);
const manifest = JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf8"));

/** Every extension tsc emits from src/ (allowJs), so nothing ships unseen. */
const MODULE_EXTENSIONS = [".js", ".cjs", ".mjs", ".ts", ".mts", ".cts"];
const isTest = (name) => /\.test\.(js|cjs|mjs|ts|mts|cts)$/.test(name);
/** A test helper by name: `x-fixture.ts`, `x-fixtures.mjs` — not a module, not shipped (publish.yml greps the tarball for the same suffix). */
export const isFixture = (name) => /-fixtures?\.(js|cjs|mjs|ts|mts|cts)$/.test(name);
const stem = (name) => name.replace(/\.(js|cjs|mjs|ts|mts|cts)$/, "");

/**
 * The non-test module names of `dir` (no extension, posix-relative to `dir`),
 * sorted — walked RECURSIVELY, so a module in a subdirectory shows up as
 * `sub/name`.
 */
export function moduleNames(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        !isTest(entry.name) &&
        !isFixture(entry.name) &&
        MODULE_EXTENSIONS.some((extension) => entry.name.endsWith(extension)),
    )
    .map((entry) => stem(join(relative(dir, entry.parentPath), entry.name).split(sep).join("/")))
    .sort();
}

/** The hook scripts, which the apm package carries under harness/.apm/hooks/scripts/ (ADR-0250). */
export const HOOK_NAMES = [
  // The hook bodies.
  "post-write",
  "stop-gate",
  "format-changed",
  "graphify-refresh",
  // The PreToolUse guards.
  "guard-agent-background",
  "guard-bash-background",
  "guard-file-main-reds",
  "guard-subagent-sendmessage",
  // The SessionStart install gate and the hooks' shared helpers.
  "ensure-deps",
  "hook-common",
];
/** The package modules the hooks hold byte copies of (harness-pins.test.mjs pins the bytes). */
export const HOOK_SHARED_COPIES = ["deps-marker", "harness-config"];
const HOOK_SCRIPTS = join("harness", ".apm", "hooks", "scripts");

/** The public-only scripts that stay in scripts/; the families go by prefix below. */
export const SCRIPTS_NAMES = [
  "dev",
  "dev-ports",
  "dev-auth-base-url",
  "db-migrate",
  "image-inputs",
  "release-publish-version",
  "release-publish-readback",
  "mutation-affected",
  "verify-crawler-policy",
  "readmes",
  "typeset-og-tagline",
  "smoke-deployed-commit",
  "smoke-services",
  "docs-indexnow",
  "docs-indexnow-receipts",
  "docs-indexnow-rules",
  "control-byte-scan",
  "js-source-view",
  "sweep-fs",
  "sync-child-calls",
  // The before-and-after artifact of a UI pull request (ADR-0275).
  "pr-screens",
  // The root test lanes (ADR-0220) and `just test-int`'s body.
  "test-lanes",
  "test-int",
  // Records signatures, restarts the check and clears prompts for the CLA gate (ADR-0090).
  "cla-gate",
];
/**
 * What ADR-0250 keeps out of the package: the hooks and the public-only
 * scripts, with the prefixes below.
 */
export const BANNED_NAMES = [...HOOK_NAMES, ...SCRIPTS_NAMES];
/** The public-only families, by prefix; `check-specs-archive` is the one `check-` member. */
export const BANNED_PREFIXES = ["check-", "ee-", "brand-", "generate-"];
const BANNED_EXCEPTIONS = new Set(["check-specs-archive"]);

/** The members of `dir` the banned list names (by basename) — empty for a package in shape. */
export function bannedMembers(dir) {
  return moduleNames(dir).filter((name) => {
    const base = basename(name);
    return (
      !BANNED_EXCEPTIONS.has(base) &&
      (BANNED_NAMES.includes(base) || BANNED_PREFIXES.some((prefix) => base.startsWith(prefix)))
    );
  });
}

/**
 * The two-sided census of `dir` against the lists, one finding per
 * line and none when they agree: every module stem of `dir` is banned by name
 * or by prefix, every name matches exactly one stem, every prefix matches at
 * least one, and no exception lives there. The stems keep their subdirectory,
 * so a module under one is on no line until it is declared as `sub/name`.
 * Residue, stated: the walk is `moduleNames`, so a test or a `-fixture(s)`
 * helper in scripts/ is on no census line — they are not modules and ship
 * nowhere, which is the same reason the package census skips them; a test
 * left behind by a move is the shared-basename test's catch, not this one's.
 */
export function scriptsCensus(dir, names, prefixes, exceptions = BANNED_EXCEPTIONS) {
  const stems = moduleNames(dir);
  const findings = [];
  for (const stem of stems) {
    if (!names.includes(stem) && !prefixes.some((prefix) => stem.startsWith(prefix))) {
      findings.push(`${stem}: on no line — move it to the package or declare it here`);
    }
  }
  for (const name of names) {
    const hits = stems.filter((stem) => stem === name).length;
    if (hits !== 1) findings.push(`${name}: names ${hits} modules — a dead entry`);
  }
  for (const prefix of prefixes) {
    if (!stems.some((stem) => stem.startsWith(prefix))) {
      findings.push(`${prefix}: matches no module — a dead prefix`);
    }
  }
  for (const exception of exceptions) {
    if (stems.includes(exception)) findings.push(`${exception}: an exception living here`);
  }
  return findings;
}

const exportTarget = (value) => (typeof value === "string" ? value : value.import);

test("files ships dist/, sast-rules/ and update-reader/, and every export is a module of src/ under its own name", () => {
  assert.deepEqual(manifest.files, ["dist", "sast-rules", "update-reader"]);
  const names = moduleNames(SRC);
  assert.ok(Object.keys(manifest.exports).length > 0);
  for (const [key, value] of Object.entries(manifest.exports)) {
    const target = exportTarget(value);
    assert.match(target, /^\.\/src\//, `${key} points outside src/`);
    assert.ok(existsSync(join(PACKAGE_DIR, target)), `${key}: ${target} is missing`);
    const name = stem(target.slice("./src/".length));
    assert.ok(names.includes(name), `${key}: ${target} is a test or a fixture, not a module`);
    assert.equal(name, key.slice(2), `${key} names another module`);
    if (target.endsWith(".ts")) {
      assert.deepEqual(
        value,
        { types: target, import: target },
        `${key} (.ts) needs types + import`,
      );
    } else {
      assert.equal(typeof value, "string", `${key} (.mjs) is a plain path`);
    }
  }
});

test("every bin is mw-<basename> of a module of src/", () => {
  const names = moduleNames(SRC);
  assert.ok(Object.keys(manifest.bin).length > 0);
  for (const [name, target] of Object.entries(manifest.bin)) {
    assert.match(target, /^\.\/src\//, `${name} points outside src/`);
    const module = stem(target.slice("./src/".length));
    assert.ok(names.includes(module), `${name}: ${target} is not a module of src/`);
    assert.ok(existsSync(join(PACKAGE_DIR, target)), `${name}: ${target} is missing`);
    assert.equal(name, `mw-${module}`);
  }
});

test("publishConfig carries the same exports and bin keys, every value under dist/ with the emitted extension", () => {
  const { publishConfig } = manifest;
  assert.deepEqual(Object.keys(publishConfig.exports).sort(), Object.keys(manifest.exports).sort());
  assert.deepEqual(Object.keys(publishConfig.bin).sort(), Object.keys(manifest.bin).sort());
  const emitted = (srcPath) => srcPath.replace(/^\.\/src\//, "./dist/").replace(/\.ts$/, ".js");
  for (const [key, value] of Object.entries(manifest.exports)) {
    const packed = publishConfig.exports[key];
    const target = emitted(exportTarget(value));
    assert.match(target, /^\.\/dist\//);
    if (target.endsWith(".js")) {
      assert.deepEqual(packed, { types: target.replace(/\.js$/, ".d.ts"), import: target }, key);
    } else {
      assert.equal(packed, target, key);
    }
  }
  for (const [name, target] of Object.entries(manifest.bin)) {
    assert.equal(publishConfig.bin[name], emitted(target), name);
  }
});

test("a fixture is not a module: the predicate skips it like a test, and the build excludes it by the same two patterns", (t) => {
  const planted = mkdtempSync(join(tmpdir(), "mw-harness-fixture-"));
  t.after(() => rmSync(planted, { recursive: true, force: true }));
  // The three planted names yield no module at all…
  writeFileSync(join(planted, "x-fixtures.mjs"), "");
  writeFileSync(join(planted, "y-fixture.ts"), "");
  writeFileSync(join(planted, "z.test.mjs"), "");
  assert.deepEqual(moduleNames(planted), []);
  // …and a fixture beside its module leaves the module alone on the census.
  writeFileSync(join(planted, "x.mjs"), "");
  assert.deepEqual(moduleNames(planted), ["x"]);
  // The predicate's teeth, by spelling, against the names it must not take.
  for (const name of ["x-fixtures.mjs", "y-fixture.ts", "review-consumer-fixtures.ts"]) {
    assert.ok(isFixture(name), name);
  }
  for (const name of ["fixture.mjs", "fixtures.ts", "x-fixture.json", "prefixture.mjs"]) {
    assert.ok(!isFixture(name), name);
  }
  // The build excludes exactly what the census skips: tests and both suffixes.
  const build = JSON.parse(readFileSync(join(PACKAGE_DIR, "tsconfig.build.json"), "utf8"));
  assert.deepEqual(build.exclude, ["src/**/*.test.*", "src/**/*-fixture.*", "src/**/*-fixtures.*"]);
});

test("a moved file left no copy behind: scripts/ and src/ share no basename, and the hooks share only their two copies", () => {
  const scripts = new Set(readdirSync(join(repoRoot(), "scripts")));
  const copies = readdirSync(SRC).filter((name) => scripts.has(name));
  assert.deepEqual(copies, []);
  assert.ok(scripts.has("test-lanes.mjs"), "scripts/ was not the real directory");
  const hooks = new Set(readdirSync(join(repoRoot(), HOOK_SCRIPTS)));
  assert.deepEqual(
    readdirSync(SRC)
      .filter((name) => hooks.has(name))
      .sort(),
    HOOK_SHARED_COPIES.map((name) => `${name}.mjs`),
  );
});

test("the consumer-side and public-only names are absent, and the banned list fires on a planted hit", (t) => {
  assert.deepEqual(bannedMembers(SRC), []);
  const planted = mkdtempSync(join(tmpdir(), "mw-harness-banned-"));
  t.after(() => rmSync(planted, { recursive: true, force: true }));
  writeFileSync(join(planted, "repo-root.mjs"), "");
  writeFileSync(join(planted, "check-specs-archive.mjs"), "");
  writeFileSync(join(planted, "stop-gate.test.mjs"), "");
  assert.deepEqual(bannedMembers(planted), [], "the exception and a test file must not fire");
  // Every emitted extension and a subdirectory: tsc emits them all into dist/.
  writeFileSync(join(planted, "stop-gate.cjs"), "");
  writeFileSync(join(planted, "ensure-deps.mts"), "");
  writeFileSync(join(planted, "check-brand-og.js"), "");
  writeFileSync(join(planted, "generate-llms.mjs"), "");
  mkdirSync(join(planted, "hooks"));
  writeFileSync(join(planted, "hooks", "hook-common.mjs"), "");
  assert.deepEqual(bannedMembers(planted), [
    "check-brand-og",
    "ensure-deps",
    "generate-llms",
    "hooks/hook-common",
    "stop-gate",
  ]);
  // A subdirectory module keeps its directory in its name.
  assert.ok(moduleNames(planted).includes("hooks/hook-common"));
});

test("the banned list is the census of scripts/ and of the hook scripts — green on the real directories, red on a stray module and on a dead entry", (t) => {
  const scripts = join(repoRoot(), "scripts");
  assert.ok(existsSync(join(scripts, "test-lanes.mjs")), "scripts/ was not the real directory");
  assert.deepEqual(scriptsCensus(scripts, SCRIPTS_NAMES, BANNED_PREFIXES), []);
  const hooks = join(repoRoot(), HOOK_SCRIPTS);
  assert.ok(existsSync(join(hooks, "stop-gate.mjs")), "the hook directory was not the real one");
  assert.deepEqual(scriptsCensus(hooks, [...HOOK_NAMES, ...HOOK_SHARED_COPIES], [], new Set()), []);
  assert.deepEqual(
    moduleNames(scripts).filter((name) => BANNED_EXCEPTIONS.has(name)),
    [],
    "an exception is a package member, never a scripts/ one",
  );
  // The planted audit, both signs, against a directory this test made.
  const planted = mkdtempSync(join(tmpdir(), "mw-harness-census-"));
  t.after(() => rmSync(planted, { recursive: true, force: true }));
  writeFileSync(join(planted, "dev.mjs"), "");
  writeFileSync(join(planted, "check-x.mjs"), "");
  writeFileSync(join(planted, "dev.test.mjs"), "");
  const names = ["dev"];
  const prefixes = ["check-"];
  assert.deepEqual(scriptsCensus(planted, names, prefixes), []);
  // A module on no line: the directory grew past the list.
  writeFileSync(join(planted, "brand-new.mjs"), "");
  assert.deepEqual(scriptsCensus(planted, names, prefixes), [
    "brand-new: on no line — move it to the package or declare it here",
  ]);
  rmSync(join(planted, "brand-new.mjs"));
  // A line on no module: the list outlived the directory, by name and by prefix.
  assert.deepEqual(scriptsCensus(planted, [...names, "nonesuch"], prefixes), [
    "nonesuch: names 0 modules — a dead entry",
  ]);
  assert.deepEqual(scriptsCensus(planted, names, [...prefixes, "zz-"]), [
    "zz-: matches no module — a dead prefix",
  ]);
  // An exception living in scripts/ is a package member that never moved.
  writeFileSync(join(planted, "check-specs-archive.mjs"), "");
  assert.deepEqual(scriptsCensus(planted, names, prefixes), [
    "check-specs-archive: an exception living here",
  ]);
  rmSync(join(planted, "check-specs-archive.mjs"));
  // A subdirectory module is on no line until declared with its directory.
  mkdirSync(join(planted, "sub"));
  writeFileSync(join(planted, "sub", "dev.mjs"), "");
  assert.deepEqual(scriptsCensus(planted, names, prefixes), [
    "sub/dev: on no line — move it to the package or declare it here",
  ]);
  assert.deepEqual(scriptsCensus(planted, [...names, "sub/dev"], prefixes), []);
});
