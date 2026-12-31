// The graphify pip lock's automerge class is a RESOLVED property of
// renovate.json, not a rule you can read off one entry: packageRules merge in
// order, later keys winning, so the rule that grants the graphify toolchain
// (`.github/graphify/requirements.in` and the lock compiled from it) its
// 14-day automerge only works from BEHIND the "runtime-dependency minor: no
// automerge" rule (ADR-0128). This resolves the config the way Renovate does
// for the updates that matter and pins the outcome, so a reorder that quietly
// re-parks pip minors is red offline. The lock reaches Renovate only if the
// pip-compile pattern matches it AND Renovate can parse the command in its
// header; either miss leaves the lock with no manager and no pull request, so
// both are pinned here, together with the pin the two files share.
//
// The matcher is a deliberate subset — every `match*` key this file uses, and
// nothing else. An unknown key throws rather than silently matching, so a
// rule written with a matcher this model does not know cannot pass by
// accident.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = ".github/graphify/requirements.in";
const LOCK = ".github/graphify/requirements.txt";
const read = (path) => readFileSync(join(REPO_ROOT, path), "utf8");
const renovateConfig = () => JSON.parse(read("renovate.json"));

// Renovate's package-name patterns as used here: exact, or a trailing `/*`.
const nameMatches = (pattern, name) =>
  pattern.endsWith("/*") ? name.startsWith(pattern.slice(0, -1)) : pattern === name;

const MATCHERS = {
  matchUpdateTypes: (want, u) => want.includes(u.updateType),
  matchManagers: (want, u) => want.includes(u.manager),
  matchDatasources: (want, u) => want.includes(u.datasource),
  // Renovate's files.ts: the package file first, then each of its lock files.
  matchFileNames: (want, u) =>
    want.includes(u.packageFile) || (u.lockFiles ?? []).some((f) => want.includes(f)),
  matchDepTypes: (want, u) => u.depType !== undefined && want.includes(u.depType),
  matchPackageNames: (want, u) => want.some((p) => nameMatches(p, u.packageName)),
};

function resolve(rules, update) {
  const resolved = {};
  for (const rule of rules) {
    const keys = Object.keys(rule).filter((k) => k.startsWith("match"));
    for (const key of keys) {
      assert.ok(
        MATCHERS[key],
        `renovate.json uses ${key}, which this model does not know — teach it`,
      );
    }
    if (!keys.every((key) => MATCHERS[key](rule[key], update))) continue;
    for (const [key, value] of Object.entries(rule)) {
      if (!key.startsWith("match") && key !== "description") resolved[key] = value;
    }
  }
  return resolved;
}

// A pip-compile update of the graphify toolchain: the package file is the
// source, the lock rides in lockFiles. graphifyy itself carries no depType;
// a transitive line moves as `indirect`, only on a vulnerability alert, whose
// own `vulnerabilityAlerts` block (outside this model) then clears the age.
// The `dependencies` shape exists so the pin holds even if a Renovate release
// starts labelling these that way, which is exactly the case the ordering
// protects against.
const pipUpdate = (updateType, depType) => ({
  manager: "pip-compile",
  datasource: "pypi",
  packageFile: SOURCE,
  lockFiles: [LOCK],
  packageName: depType === "indirect" ? "pydantic-core" : "graphifyy",
  updateType,
  depType,
});

// Renovate's managerFilePatterns: `/.../` is a regex, anything else a glob;
// this repo writes the pip-compile one as a regex only.
const patternMatches = (pattern, path) => {
  assert.ok(pattern.startsWith("/") && pattern.endsWith("/"), `${pattern}: teach the glob form`);
  return new RegExp(pattern.slice(1, -1)).test(path);
};

// The header options this lock uses, as Renovate's pip-compile common.ts
// reads them for `uv`: a flag stands alone, an option with a value must be
// written `--option=value` (the spaced form throws, and the file is skipped).
// Anything else throws here rather than guessing what Renovate allows.
const HEADER_FLAGS = ["--universal", "--generate-hashes"];
const HEADER_VALUED = ["--python-version", "--output-file"];

function parseHeader(lock) {
  const line = lock
    .split("\n")
    .slice(0, 3)
    .find((l) => l.startsWith("#    uv pip compile "));
  assert.ok(line, "the lock's header carries no uv pip compile command");
  const args = line.slice("#    uv pip compile ".length).trim().split(/\s+/);
  const parsed = { sources: [], options: {} };
  for (const arg of args) {
    if (!arg.startsWith("-")) {
      parsed.sources.push(arg);
      continue;
    }
    const [option, value] = arg.split("=");
    if (value === undefined) {
      assert.ok(HEADER_FLAGS.includes(arg), `${arg}: Renovate rejects it, or teach it here`);
      parsed.options[arg] = true;
    } else {
      assert.ok(HEADER_VALUED.includes(option), `${option}: Renovate rejects it, or teach it here`);
      parsed.options[option] = value;
    }
  }
  return parsed;
}

test("graphify toolchain: minor, patch and digest resolve to automerge after 14 days", () => {
  const rules = renovateConfig().packageRules;
  for (const updateType of ["minor", "patch", "digest"]) {
    for (const depType of [undefined, "dependencies"]) {
      const got = resolve(rules, pipUpdate(updateType, depType));
      assert.equal(got.automerge, true, `${updateType}/${depType}: automerge`);
      assert.equal(got.minimumReleaseAge, "14 days", `${updateType}/${depType}: age`);
    }
    const indirect = resolve(rules, pipUpdate(updateType, "indirect"));
    assert.equal(indirect.automerge, true, `${updateType}/indirect: automerge`);
  }
});

test("graphify toolchain: a major still waits for a human", () => {
  const got = resolve(renovateConfig().packageRules, pipUpdate("major", undefined));
  assert.equal(got.automerge, false);
  assert.ok(got.labels.includes("major-update"));
});

test("another pip-compile file inherits none of it", () => {
  const got = resolve(renovateConfig().packageRules, {
    ...pipUpdate("minor", "dependencies"),
    packageFile: "apps/backend/requirements.in",
    lockFiles: ["apps/backend/requirements.txt"],
  });
  assert.notEqual(got.automerge, true);
});

test("Renovate reaches the graphify lock: the pattern matches it, not its source, and its header parses", () => {
  const patterns = renovateConfig()["pip-compile"].managerFilePatterns;
  const reads = (path) => patterns.some((p) => patternMatches(p, path));
  assert.ok(reads(LOCK), `${LOCK} is not read: Renovate would open nothing`);
  // A matched source makes Renovate skip the lock it feeds ("lock file acts
  // as source file", pip-compile extract.ts): the same silent nothing.
  assert.ok(!reads(SOURCE), `${SOURCE} is read: Renovate would skip the lock`);
  const header = parseHeader(read(LOCK));
  assert.deepEqual(header.sources, [SOURCE]);
  assert.equal(header.options["--output-file"], LOCK);
});

test("the source pin and the lock pin the same graphifyy", () => {
  const source = read(SOURCE).match(/^graphifyy\[[^\]]*\]==(\S+)$/m);
  const locked = read(LOCK).match(/^graphifyy==(\S+) \\$/m);
  assert.ok(source && locked, "graphifyy pin missing from one of the two files");
  assert.equal(source[1], locked[1], "requirements.in and the lock pin different graphifyy");
});
