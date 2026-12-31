import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";
import { expect, test } from "vitest";
import { type GeneratedNames, generatedNames, generatedNamesOf } from "./generated-names";

const turboJson = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "turbo.json"),
  "utf8",
);

test("the names are the ones this package's test task negates, and no fewer than the tools here write", () => {
  const { directories, files } = generatedNames();
  const config: { tasks: { test: { inputs: string[] } } } = parse(turboJson);
  // A negation inside the package (mcp's release file) is the package's own business.
  const negations = config.tasks.test.inputs.filter((input) => input.startsWith("!$TURBO_ROOT$/"));
  expect(
    [
      ...[...directories].map((name) => `!$TURBO_ROOT$/**/${name}/**`),
      ...[...files].map((name) => `!$TURBO_ROOT$/**/${name}`),
    ].sort(),
  ).toEqual([...negations].sort());
  // A floor, because a walk pruned by nothing still returns files.
  expect(directories.size).toBeGreaterThanOrEqual(10);
  expect(files.size).toBeGreaterThanOrEqual(1);
});

const turboJsonWith = (...inputs: string[]) => JSON.stringify({ tasks: { test: { inputs } } });

test("a negation is read in either spelling of the root, through comments, and only from the root", () => {
  const read = generatedNamesOf(`{
    // a comment, as the real file carries
    "tasks": { "test": { "inputs": [
      "$TURBO_DEFAULT$",
      "$TURBO_ROOT$/apps/**/*.ts",
      "!$TURBO_ROOT$/**/dist/**",
      "!../../**/.next/**",
      "!$TURBO_ROOT$/**/next-env.d.ts",
      "!src/fixtures/**",
    ] } }
  }`);
  expect([...read.directories].sort()).toEqual([".next", "dist"]);
  expect([...read.files]).toEqual(["next-env.d.ts"]);
  expect(generatedNamesOf("{}")).toEqual({ directories: new Set(), files: new Set() });
});

test("a negation from the root that names neither a directory nor a file is refused", () => {
  for (const negation of [
    "!$TURBO_ROOT$/apps/docs/.source/**",
    "!$TURBO_ROOT$/**/dist/**/*.d.ts",
    "!$TURBO_ROOT$/**/*.d.ts",
    "!$TURBO_ROOT$/**/dist/",
    "!../../**",
  ]) {
    expect(() => generatedNamesOf(turboJsonWith(negation)), negation).toThrow(/neither/);
  }
});

/** A walk pruned the way the sweeps prune: by directory name before descending, by file name before reading. */
function walk(root: string, names: GeneratedNames, dir = root): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory())
      return names.directories.has(entry.name) ? [] : walk(root, names, full);
    return names.files.has(entry.name) ? [] : [relative(root, full).split(sep).join("/")];
  });
}

test("in a tree of its own, nothing under a negated name is returned from an app or a package, and a name that only contains one is", () => {
  const names = generatedNames();
  const root = mkdtempSync(join(tmpdir(), "generated-names-"));
  const plant = (path: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), "export {};\n");
  };
  try {
    for (const owner of ["apps/docs", "packages/schema"]) {
      for (const name of names.directories) {
        plant(`${owner}/${name}/planted.ts`);
        plant(`${owner}/src/deep/${name}/nested/planted.ts`);
      }
      for (const name of names.files) {
        plant(`${owner}/${name}`);
        plant(`${owner}/src/${name}`);
      }
    }
    const kept = [
      "apps/docs/builder/kept.ts",
      "apps/docs/next-env.d.ts.md",
      "apps/docs/src/distribution.ts",
      "packages/schema/src/dist.ts",
    ];
    for (const path of kept) plant(path);
    expect(walk(root, names).sort()).toEqual(kept);
    // …and the plants are what the names dropped: with none, every one is returned.
    const all = walk(root, { directories: new Set(), files: new Set() });
    expect(all.length).toBe(kept.length + 4 * (names.directories.size + names.files.size));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
