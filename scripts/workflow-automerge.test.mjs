import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parse as parseYaml } from "yaml";
import { SELF_CHECK_NAME } from "../packages/harness/src/judged-rows.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// The concurrency the workflow declares is `workflow-concurrency.test.mjs`'s,
// which runs its starts. What stays here is the one job's key: the check-run
// name the gate leaves out of its own verdict, which the workflow cannot read
// from the gate.
const WORKFLOW = ".github/workflows/automerge.yml";

const doc = parseYaml(readFileSync(join(REPO_ROOT, WORKFLOW), "utf8"));

test("the one job's key is the check-run name the gate leaves out of its own verdict", () => {
  assert.deepEqual(Object.keys(doc?.jobs ?? {}), [SELF_CHECK_NAME]);
});

// The job installs one package's runtime dependencies, so everything the
// scripts it runs import from outside the repository has to be declared there.
// The walk follows relative imports from the entries, read with the TypeScript
// parser; a package name it meets must be a `dependencies` key. Its reach is
// what that parser lists: static imports, re-exports and `import("literal")`.
// A specifier computed at run time (`createRequire`, `import(variable)`,
// `import.meta.resolve`) is outside it — the job's own run is what catches
// that, as a module the narrowed install never placed.
const HARNESS = join(REPO_ROOT, "packages", "harness");
const ENTRIES = ["automerge-loop.mjs", "automerge-gate.mjs", "automerge-stack.mjs"];
const packageOf = (specifier) =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
function externalImports(entries, read = (path) => readFileSync(path, "utf8")) {
  const seen = new Set();
  const external = new Set();
  const queue = entries.map((name) => join(HARNESS, "src", name));
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const { fileName } of ts.preProcessFile(read(file), true, true).importedFiles) {
      if (fileName.startsWith("node:")) continue;
      if (fileName.startsWith(".")) queue.push(resolve(dirname(file), fileName));
      else external.add(packageOf(fileName));
    }
  }
  return { files: seen, external: [...external].sort() };
}

test("the scripts the job runs import nothing the harness package does not declare", () => {
  const declared = Object.keys(
    JSON.parse(readFileSync(join(HARNESS, "package.json"), "utf8")).dependencies,
  );
  const { files, external } = externalImports(ENTRIES);
  for (const file of files)
    assert.ok(existsSync(file), `${file}: an import the walk could not follow`);
  // Non-vacuous: the walk reached the reader that brings the one real import.
  assert.ok(files.has(join(HARNESS, "src", "github-read.ts")));
  assert.ok(external.includes("http-parser-js"));
  assert.deepEqual(
    external.filter((name) => !declared.includes(name)),
    [],
  );

  // A new outside import is caught where it is written, wherever in the graph.
  const planted = externalImports(ENTRIES, (path) =>
    path.endsWith("paged-read.mjs")
      ? `import "@scope/undeclared/sub";\n${readFileSync(path, "utf8")}`
      : readFileSync(path, "utf8"),
  );
  assert.ok(planted.external.includes("@scope/undeclared"));
});
