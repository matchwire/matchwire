import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// The docs app takes no workspace dependency, so lib/indexnow.ts is a COPY of
// the schema package's IndexNow wire rules. Identity is pinned byte for byte;
// the original's own case tables are run against the original in
// packages/schema/src/boundary/indexnow.test.ts.

const HERE = dirname(fileURLToPath(import.meta.url));
const DOCS_COPY = join(HERE, "../lib/indexnow.ts");
const ORIGINAL = join(HERE, "../../../packages/schema/src/boundary/indexnow.ts");

test("lib/indexnow.ts is byte-identical to the schema package's module", () => {
  assert.equal(readFileSync(DOCS_COPY, "utf8"), readFileSync(ORIGINAL, "utf8"));
});
