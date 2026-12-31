import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PARSER_CALL = /\bexpress\.(?:json|urlencoded|raw|text)\(((?:[^()]|\([^()]*\))*)\)/g;
const EXPRESS_IMPORT = /\bimport\s+([^;]*?)\s+from\s+["'](express|body-parser)["']/g;

const tracked = (...patterns) =>
  execFileSync("git", ["ls-files", "-z", "--", ...patterns], { cwd: ROOT, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
const sources = () => tracked("apps/*.ts", "packages/*.ts").filter((p) => !/\.test\.ts$/.test(p));
const read = (path) => readFileSync(join(ROOT, path), "utf8");

test("express is a dependency of the two packages the sweep walks, and body-parser of none", () => {
  const dependents = tracked("apps/*/package.json", "packages/*/package.json").filter((path) => {
    const pkg = JSON.parse(read(path));
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    return "express" in deps || "body-parser" in deps;
  });
  assert.deepEqual(dependents, ["apps/backend/package.json", "apps/web/package.json"]);
});

/** Import statements of express/body-parser the `express.<parser>(` sweep could not see. */
function importOffenders(text, path) {
  const offenders = [];
  for (const match of text.matchAll(EXPRESS_IMPORT)) {
    const [, clause, module] = match;
    const statement = match[0].replace(/\s+/g, " ");
    if (module === "body-parser") offenders.push(`${path}: ${statement}`);
    if (/\*\s+as\b/.test(clause)) offenders.push(`${path}: namespace import — ${statement}`);
    const named = /\{([^}]*)\}/.exec(clause)?.[1] ?? "";
    if (/\b(?:json|urlencoded|raw|text)\b/.test(named)) {
      offenders.push(`${path}: destructures a parser — ${statement}`);
    }
  }
  return offenders;
}

test("the import check fires on every spelling that would hide a parser from the sweep", () => {
  const planted = [
    'import bodyParser from "body-parser";',
    'import * as expressLib from "express";',
    'import express, { json } from "express";',
    'import {\n  Router,\n  urlencoded,\n} from "express";',
  ];
  for (const source of planted) {
    assert.equal(importOffenders(source, "x.ts").length, 1, `not caught: ${source}`);
  }
  assert.deepEqual(
    importOffenders('import express, { type Request, Router } from "express";', "x.ts"),
    [],
  );
  assert.deepEqual(importOffenders('import type { RequestHandler } from "express";', "x.ts"), []);
});

test("every express import is the default import, so `express.<parser>(` is the only spelling", () => {
  const offenders = sources().flatMap((path) => importOffenders(read(path), path));
  assert.deepEqual(offenders, [], "an express/body-parser import the limit sweep cannot see");
});

test("every express body parser states its own limit", () => {
  const seats = [];
  const missing = [];
  for (const path of sources()) {
    for (const match of read(path).matchAll(PARSER_CALL)) {
      seats.push(path);
      if (!/\blimit\s*:/.test(match[1])) missing.push(`${path}: ${match[0]}`);
    }
  }
  assert.ok(seats.length > 0, "the sweep found no body parser at all — the pattern went stale");
  assert.deepEqual(missing, [], "body parsers without an explicit limit");
});
