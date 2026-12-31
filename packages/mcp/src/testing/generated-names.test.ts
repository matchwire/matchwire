import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";
import { expect, test } from "vitest";
import { generatedNames } from "./generated-names";

const turboJson = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "turbo.json"),
  "utf8",
);

// The reading itself — shapes, refusals, a walk over a planted tree — is held
// once, in packages/db/src/testing/generated-names.test.ts: the module is one
// text in three packages. What differs per package is the file it reads.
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
