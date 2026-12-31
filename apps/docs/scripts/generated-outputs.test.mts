import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * No test file of this package runs a script that writes the generated
 * outputs (`contracts/`, `mcp-tools.json`, `public/mcp-tools.json`).
 *
 * Those scripts empty what they write before they fill it again, and the
 * servers the test files start read the same paths in the same `node --test`
 * run: a test that ran one took the files away from under a neighbour's
 * server for a moment. The hooks of `package.json` make the outputs before any
 * test starts; a test reads them.
 *
 * What is held is the spelling: a test file carries none of the scripts' file
 * names in a string. The file is read with the TypeScript parser, so a comment
 * may name one. Not seen here: a test that builds the name out of parts, one
 * that runs the package script or a hook by its name (`sync:contracts`,
 * `pretest`), one that imports a helper naming the script, one that writes
 * an output with its own `fs` call, and a writer whose file is not named
 * `sync-*.mjs`.
 */

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const SELF = basename(fileURLToPath(import.meta.url));

/** The scripts that write a generated output, by file name. */
const WRITERS = ["sync-contracts.mjs", "sync-mcp-tools.mjs"];
const WRITER_NAME = /^sync-.+\.mjs$/;
const TEST_NAME = /\.test\.m[jt]s$/;

/** The text of every string and template part the source holds. */
function stringsOf(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    false,
    fileName.endsWith(".mts") ? ts.ScriptKind.TS : ts.ScriptKind.JS,
  );
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) found.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** The writers a test file names in a string. */
function writersNamed(fileName: string, source: string): string[] {
  const strings = stringsOf(fileName, source);
  return WRITERS.filter((writer) => strings.some((text) => text.includes(writer)));
}

test("the scripts that write a generated output are the two named here", () => {
  assert.deepEqual(
    readdirSync(SCRIPTS)
      .filter((name) => WRITER_NAME.test(name))
      .sort(),
    WRITERS,
    "a script was added or removed: name it in WRITERS, and keep the tests from running it",
  );
});

test("no test file names a script that writes a generated output", () => {
  const walked = readdirSync(SCRIPTS)
    .filter((name) => TEST_NAME.test(name) && name !== SELF)
    .sort();
  // Two of the files that read the outputs are in the walk, and this file is the
  // only one left out of it.
  for (const reader of ["mcp-tools.test.mjs", "schema-serving.test.mjs"]) {
    assert.ok(walked.includes(reader), `${reader} was not walked`);
  }
  assert.ok(TEST_NAME.test(SELF), `${SELF} is not a test file`);
  assert.deepEqual(
    walked.flatMap((name) =>
      writersNamed(name, readFileSync(join(SCRIPTS, name), "utf8")).map(
        (writer) => `${name} names ${writer}`,
      ),
    ),
    [],
    "a test reads the generated outputs and never runs the script that writes them",
  );
});
