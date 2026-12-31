import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// A test that owns a database takes it from the harness (`createTestDb`,
// `createScratchDb`), whose pool and `drop()` survive the forced drop. A
// `DROP DATABASE` written in a test is that teardown without the guard: a
// connection it cuts is an uncaught 57P01 in a run whose tests all passed.

const srcDir = join(dirname(fileURLToPath(import.meta.url)), "..");

const HAND_WRITTEN_DROP = /drop\s+database/i;

/** Every TypeScript file under `src`: a helper a test calls is read too. */
const sources = readdirSync(srcDir, { recursive: true, encoding: "utf8" })
  .filter((path) => path.endsWith(".ts"))
  .map((path) => path.split(sep).join("/"))
  .sort();

/**
 * The files that do write it: the harness and its own tests, this file's own
 * comment, and the docs script, which holds one `Client` and no pool.
 */
const WRITES_THE_STATEMENT = [
  "scripts/generate-docs.ts",
  "testing/hand-written-drop.test.ts",
  "testing/harness.integration.test.ts",
  "testing/harness.ts",
];

const read = (path: string) => readFileSync(join(srcDir, path), "utf8");

describe("hand-written database teardown", () => {
  it("is in no file under src but the harness's own", () => {
    expect(
      sources.filter((path) => HAND_WRITTEN_DROP.test(read(path))),
      "take the database from createScratchDb(tag) and end with its drop()",
    ).toEqual(WRITES_THE_STATEMENT);
  });

  it("walks the tests that take a scratch database", () => {
    expect(
      sources.filter(
        (path) => path.endsWith(".integration.test.ts") && read(path).includes("createScratchDb("),
      ),
    ).toContain("testing/harness.integration.test.ts");
  });
});
