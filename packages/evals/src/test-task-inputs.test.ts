import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "jsonc-parser";
import { expect, test } from "vitest";
import { PURPOSE_CATALOG } from "./quality-purposes";

/**
 * Turbo replays this package's `test` from cache unless a hashed file moved,
 * and it hashes a file outside the package only when `turbo.json` names it.
 * A test here reads such files by name out of a list a module holds — the
 * purpose catalog's related paths — which is a read the repo-wide guard cannot
 * follow (`scripts/turbo-root-inputs.test.mjs` reads the paths a test file
 * spells in a call, not the entries of a list or the reads of a module it
 * imports). So the list is held against the declaration here, in both
 * directions: a file added to the list without an input is red, and so is an
 * input the list does not name (docs/decisions/0062).
 */

const root = resolve(import.meta.dirname, "../../..");
const ROOT_PREFIX = "$TURBO_ROOT$/";
/** The unit lanes' shared floor, which every task that declares inputs names again. */
const SHARED_FLOOR = "vitest.base.ts";

test("the inputs this lane names from the root are the catalog's paths, and no others", () => {
  const config: { tasks: { test: { inputs: string[] } } } = parse(
    readFileSync(resolve(root, "packages/evals/turbo.json"), "utf8"),
  );
  const declared = config.tasks.test.inputs;
  // Nothing but the package itself is spelled another way: a negation of a
  // root file, or a path that climbs out of the package, would change what is
  // hashed without passing through the comparison below.
  expect(declared.filter((input) => !input.startsWith(ROOT_PREFIX))).toEqual(["$TURBO_DEFAULT$"]);
  const inputs = declared
    .filter((input) => input.startsWith(ROOT_PREFIX))
    .map((input) => input.slice(ROOT_PREFIX.length))
    .filter((input) => input !== SHARED_FLOOR)
    .sort();
  const read = PURPOSE_CATALOG.flatMap((p) => [...p.paths]);

  expect(inputs).toEqual([...new Set(read)].sort());
});
