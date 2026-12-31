import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  CONTRACT_FILE_PATTERN,
  contractFileName,
  readContractBody,
  schemaRows,
  servedPathFor,
} from "../lib/schema-contracts.ts";

// Three-way drift gate for canonical contract serving (ADR-0065).
// packages/schema/contracts/ is the source of truth — enumerating IT (not the
// synced copy) means a contract added without serving, a filename that breaks
// the <contract>.v<major>.schema.json convention, or an `$id` that drifts from
// its served path all fail this suite. (a) `$id` path ⇄ filename-derived served
// path (the `$id` itself is packages/schema's own contracts test's), (b) resolver
// serves byte-identical content at the `$id` path, (c) resolver rejects paths
// with no corresponding file.
//
// The copy under apps/docs/contracts/ is read here and never written: the
// pre{dev,build,typecheck,test} hooks make it, and the servers the other test
// files start are answering /schema/… out of that directory while this file
// runs. A copy that is missing or stale fails with the command that remakes it.

const DOCS = join(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = join(DOCS, "..", "..", "packages", "schema", "contracts");
const SYNCED = join(DOCS, "contracts");
const REMAKE =
  "apps/docs/contracts/ is not the copy the hooks make — run `pnpm --filter @matchwire/docs sync:contracts`";

const sourceFiles = readdirSync(SOURCE)
  .filter((f) => f.endsWith(".schema.json"))
  .sort();

test("source dir is non-empty and every filename follows <contract>.v<major>.schema.json", () => {
  assert.ok(sourceFiles.length > 0, "no contract snapshots found — wrong source dir?");
  for (const file of sourceFiles) {
    assert.match(file, CONTRACT_FILE_PATTERN, `${file}: breaks the ADR-0065 naming convention`);
  }
});

test("(a) every contract's $id path is the path its filename is served at", () => {
  for (const file of sourceFiles) {
    const { $id } = JSON.parse(readFileSync(join(SOURCE, file), "utf8"));
    assert.equal(new URL($id).pathname, servedPathFor(file), `${file}: $id path != served path`);
  }
});

test("the reference lists each source snapshot under its full ID, including frozen majors", () => {
  const expected = sourceFiles.map((file) => {
    const [, name, major] = CONTRACT_FILE_PATTERN.exec(file);
    const { $id } = JSON.parse(readFileSync(join(SOURCE, file), "utf8"));
    return { name, major: Number(major), id: $id, path: new URL($id).pathname };
  });
  assert.deepEqual(
    schemaRows(SYNCED),
    expected.sort((a, b) => (a.name === b.name ? a.major - b.major : a.name < b.name ? -1 : 1)),
  );
});

test("(b) the resolver returns byte-identical content for every contract's $id path", () => {
  for (const file of sourceFiles) {
    const [, contract, major] = CONTRACT_FILE_PATTERN.exec(file);
    const served = readContractBody(contract, major, SYNCED);
    assert.ok(
      served !== null,
      `${file}: resolver returned 404 for a committed contract — ${REMAKE}`,
    );
    assert.deepEqual(
      Buffer.from(served),
      readFileSync(join(SOURCE, file)),
      `${file}: served bytes drifted from the committed snapshot — ${REMAKE}`,
    );
  }
});

test("(c) the resolver rejects paths with no corresponding file", () => {
  // Malformed pairs die at pure name resolution — a raw path join never sees them.
  const malformed = [
    ["candidate-profile", "0"], // majors start at 1
    ["candidate-profile", "1x"], // non-numeric major
    ["../candidate-profile", "1"], // traversal in contract
    ["candidate-profile", "1/.."], // traversal in major
    ["candidate-profile.v1.schema.json", ""], // filename smuggled as contract
    ["", "1"], // empty contract
    ["Candidate-Profile", "1"], // charset is lowercase-only
  ];
  for (const [contract, major] of malformed) {
    assert.equal(contractFileName(contract, major), null, `${contract}/${major}: name resolved`);
  }
  // Well-formed pairs naming no committed file die at the directory-membership
  // check; malformed ones must refuse end-to-end too.
  const unresolvable = [
    ["no-such-contract", "1"], // unknown contract
    ["candidate-profile", "999"], // unknown major
    ...malformed,
  ];
  for (const [contract, major] of unresolvable) {
    assert.equal(readContractBody(contract, major, SYNCED), null, `${contract}/${major}: served`);
  }
  // Missing directory degrades to 404, never a throw (no existence oracle).
  assert.equal(readContractBody("candidate-profile", "1", join(SYNCED, "nope")), null);
});
