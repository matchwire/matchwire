// The "is this deployment production?" rule has three homes, because none of
// the three may import another: the web app (which answers `noindex` by it),
// the docs server (no `@matchwire/*` dependency) and the worker's package
// (whose publication-delivery rules ask the same question). They
// are byte-identical copies, pinned here: a change to one that does not reach
// the others is red.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const COPIES = [
  "apps/web/app/deployment-indexing.ts",
  "apps/docs/lib/deployment-indexing.ts",
  "packages/jobs/src/deployment-indexing.ts",
];

test("the three homes of the deployment rule are one text", () => {
  const [first, ...rest] = COPIES.map((path) => readFileSync(join(REPO_ROOT, path), "utf8"));
  assert.match(first, /export function deploymentNoindex/);
  for (const [index, text] of rest.entries()) assert.equal(text, first, COPIES[index + 1]);
});
