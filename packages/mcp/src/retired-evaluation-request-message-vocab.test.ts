import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const guardFile = fileURLToPath(import.meta.url);

// Assembled so this guard never matches itself, and so a verbatim
// replace-all over any one token cannot rewrite the ban into vacuity.
const CEILING = "EVALUATION_REQUEST_" + "MESSAGE_MAX_LENGTH";
const TEST_ID = "request-" + "message";
const DETAIL_KEY = "detail." + "messageHeading";
const FORM_KEY = "form." + "messageLabel";
const FORM_TOO_LONG = "form." + "messageTooLong";
const COLUMN = "evaluation_requests" + "." + "message";

const TOKENS = [CEILING, TEST_ID, DETAIL_KEY, FORM_KEY, FORM_TOO_LONG, COLUMN] as const;
// The three that are catalog keys. A locale catalog nests its keys, so the
// dotted spelling never appears in the file's text: these are read by key path.
const CATALOG_KEYS = [DETAIL_KEY, FORM_KEY, FORM_TOO_LONG] as const;

function retiredTokensIn(text: string): string[] {
  return TOKENS.filter((token) => text.includes(token));
}

/**
 * Every dotted key path of a parsed catalog, the inner nodes included — a
 * retired key may come back as a leaf or as the parent of new leaves.
 */
function keyPathsOf(node: unknown, path = ""): string[] {
  if (node === null || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([key, child]) => {
    const here = path === "" ? key : `${path}.${key}`;
    return [here, ...keyPathsOf(child, here)];
  });
}

// i18next resolves `t("a.b", { count })` to `a.b_one`, `a.b_other`, …: a
// plural form of a retired key is that key, cardinal or ordinal. A context
// form (`a.b_male`) is not read as one: its suffix is the caller's own word.
const PLURAL_SUFFIX = /(?:_ordinal)?_(?:zero|one|two|few|many|other)$/;

/**
 * The retired catalog keys a catalog's text carries as key paths. Segments
 * align on both sides: `detail.messageHeadingNote` is another key, and a
 * namespace nested one level down still ends in the retired pair.
 */
function retiredCatalogKeysIn(text: string): string[] {
  const paths = keyPathsOf(JSON.parse(text)).map((path) => `.${path.replace(PLURAL_SUFFIX, "")}.`);
  return CATALOG_KEYS.filter((key) => paths.some((path) => path.includes(`.${key}.`)));
}

const SOURCE_ROOTS = ["apps", "packages"] as const;
const SOURCE_EXTENSIONS = [".ts", ".tsx"] as const;
/**
 * `.json` is read under these trees and nowhere else: the locale catalogs and
 * the two contract directories are where the retired words can live as JSON,
 * and `@matchwire/mcp#test` declares each of them whole as an input
 * (docs/decisions/0062; `scripts/turbo-root-inputs.test.mjs` holds the pair).
 */
const CATALOG_TREE = "apps/web/app/locales";
const JSON_TREES = [CATALOG_TREE, "packages/mcp/contracts", "packages/schema/contracts"] as const;

const isUnder = (tree: string, rel: string) => rel.startsWith(`${tree}/`);

/** Whether the walk reads the file at `rel`: source anywhere, `.json` under the three trees. */
function isScanned(rel: string): boolean {
  if (rel.endsWith(".json")) return JSON_TREES.some((tree) => isUnder(tree, rel));
  return SOURCE_EXTENSIONS.some((ext) => rel.endsWith(ext));
}

/** The retired words one scanned file carries: by text everywhere, and by key path in a catalog. */
function retiredIn(rel: string, text: string): string[] {
  const found = new Set(retiredTokensIn(text));
  if (rel.endsWith(".json") && isUnder(CATALOG_TREE, rel)) {
    for (const key of retiredCatalogKeysIn(text)) found.add(key);
  }
  return TOKENS.filter((token) => found.has(token));
}

// Reading generated files could race with the docs build.
const GENERATED = generatedNames();
/** Not generated, and not walked: this package's own exclusion, kept as it was. */
const LOCAL_SKIPPED_DIRS: readonly string[] = ["meta"];

/** Repo-relative, forward-slashed, so the comparison reads the same on any OS. */
function repoPath(root: string, full: string): string {
  return relative(root, full).split(sep).join("/");
}

function sourceFiles(dir: string, root: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = repoPath(root, full);
    // The three `.json` trees are read whole, as the task hashes them: the
    // name prune stops at their edge.
    if (JSON_TREES.some((tree) => rel === tree || isUnder(tree, rel))) {
      if (entry.isDirectory()) files.push(...sourceFiles(full, root));
      else if (entry.isFile() && isScanned(rel)) files.push(full);
      continue;
    }
    if (entry.isDirectory()) {
      if (GENERATED.directories.has(entry.name) || LOCAL_SKIPPED_DIRS.includes(entry.name))
        continue;
      files.push(...sourceFiles(full, root));
    } else if (entry.isFile() && !GENERATED.files.has(entry.name) && isScanned(rel)) {
      files.push(full);
    }
  }
  return files;
}

// A repo-wide scan costs more than an ordinary test, so this sweep declares a
// budget above the shared floor (docs/decisions/0178). File-local because the
// floor's drift guard resolves an identifier only through a same-file `const`.
const SWEEP_TIMEOUT_MS = 60_000;

// Read during collection so filesystem latency stays outside each test's timeout.
const REAL_SOURCE_TEXT = new Map<string, string>();
for (const root of SOURCE_ROOTS.map((top) => join(repoRoot, top))) {
  for (const file of sourceFiles(root, repoRoot))
    REAL_SOURCE_TEXT.set(file, readFileSync(file, "utf8"));
}

describe("retired evaluation-request message vocabulary", () => {
  it(
    "no app/package source, catalog or contract reintroduces the retired identifiers",
    () => {
      const offenders: string[] = [];
      const scanned: string[] = [];
      for (const [file, text] of REAL_SOURCE_TEXT) {
        if (file === guardFile) continue;
        const rel = repoPath(repoRoot, file);
        scanned.push(rel);
        for (const token of retiredIn(rel, text)) {
          offenders.push(`${rel}: ${token}`);
        }
      }
      expect(offenders).toEqual([]);
      // Anti-vacuity: the walk read the product, not an empty directory…
      expect(scanned.length).toBeGreaterThan(1000);
      // …and every `.json` it read sits under one of the three trees, each of
      // which gave it some.
      const json = scanned.filter((rel) => rel.endsWith(".json"));
      expect(json.filter((rel) => !JSON_TREES.some((tree) => isUnder(tree, rel)))).toEqual([]);
      expect(JSON_TREES.filter((tree) => !json.some((rel) => isUnder(tree, rel)))).toEqual([]);
      // Every list that scopes the walk carries its own identity pin: a
      // sweep's `toEqual([])` passes over nothing at all, so an entry added to
      // one has to be added in front of a reader too.
      expect(SOURCE_ROOTS).toEqual(["apps", "packages"]);
      expect(SOURCE_EXTENSIONS).toEqual([".ts", ".tsx"]);
      expect(JSON_TREES).toEqual([
        "apps/web/app/locales",
        "packages/mcp/contracts",
        "packages/schema/contracts",
      ]);
      expect(CATALOG_TREE).toBe("apps/web/app/locales");
      expect(LOCAL_SKIPPED_DIRS).toEqual(["meta"]);
    },
    SWEEP_TIMEOUT_MS,
  );
});
