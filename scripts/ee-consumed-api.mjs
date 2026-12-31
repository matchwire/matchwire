// The private edition imports the names in `ee-consumed-api.json`. Review removals as API
// changes. This check covers existence only, so types and values share one list. Ask the
// TypeScript checker to resolve star exports from source to avoid requiring a build. A
// star export through a bare specifier can still need built declarations. Keep wildcard
// exports limited to data directories because a wildcard can expose nested route and test
// files. The package and name counts prevent an empty list from passing. Every web entry
// except `./package.json` must be listed and point to app source that can be consumed
// without router type generation.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { workspaceManifests } from "./release-publish-version.mjs";

export const CONSUMED_API_FILE = "scripts/ee-consumed-api.json";

/** The packages the private side imports from today, pinned by identity in the test. */
export const CONSUMED_PACKAGES = [
  "@matchwire/db",
  "@matchwire/edition",
  "@matchwire/jobs",
  "@matchwire/mail",
  "@matchwire/mcp",
  "@matchwire/rag",
  "@matchwire/schema",
  "@matchwire/web",
];

/**
 * The packages whose `exports` are entrances for the private side alone, so
 * the list carries every key and every `default` is a source of the app. The
 * library packages keep entries the community itself reads
 * (`@matchwire/db/testing/dates`), which the list need not carry.
 */
export const ENTRANCE_PACKAGES = ["@matchwire/web"];

/** The name count the list carried when it merged; the list may grow, never shrink under this. */
export const NAME_FLOOR = 373;

export const DEFAULT_FLOORS = {
  packages: CONSUMED_PACKAGES,
  names: NAME_FLOOR,
  entrances: ENTRANCE_PACKAGES,
};

/** Every manifest directly under packages/ and apps/: package name → its directory and content. */
export function workspacePackages(root) {
  return new Map(
    workspaceManifests(root).map(({ name, path, manifest }) => [
      name,
      { dir: dirname(path), manifest },
    ]),
  );
}

/** A key of `exports` that names a directory of files rather than one module. */
export function isPatternEntry(entry) {
  return entry.includes("*");
}

/** The `default` target of `exports[entry]` — the string form or the object's `default` — or `null`. */
export function defaultOfEntry(manifest, entry) {
  const target = manifest.exports?.[entry];
  if (typeof target === "string") return target;
  if (typeof target === "object" && target !== null && typeof target.default === "string")
    return target.default;
  return null;
}

/**
 * The source file an `exports[entry]` is built from: its `types` path with
 * `./dist/` read as `./src/` and `.d.ts` as `.ts`, or with `./dist-types/`
 * read as the package root and `.d.ts` as `.ts` or `.tsx`. `null` when the
 * entry does not exist, has no `types`, or that mirror is not a file.
 */
export function sourceOfEntry(packageDir, manifest, entry) {
  const target = manifest.exports?.[entry];
  const types = typeof target === "object" && target !== null ? target.types : undefined;
  if (typeof types !== "string") return null;
  const dist = /^\.\/dist\/(.+)\.d\.ts$/.exec(types);
  if (dist !== null) {
    const source = join(packageDir, "src", `${dist[1]}.ts`);
    return existsSync(source) ? source : null;
  }
  const distTypes = /^\.\/dist-types\/(.+)\.d\.ts$/.exec(types);
  if (distTypes !== null) {
    for (const extension of [".ts", ".tsx"]) {
      const source = join(packageDir, `${distTypes[1]}${extension}`);
      if (existsSync(source)) return source;
    }
  }
  return null;
}

/**
 * Why a pattern entry's `default` names no directory — `null` when the
 * directory before its `*` exists.
 */
export function patternDirectoryViolation(packageDir, manifest, entry) {
  const target = defaultOfEntry(manifest, entry);
  if (target === null) return "has no default";
  const star = target.indexOf("*");
  if (star < 0) return `default ${target} carries no *`;
  const dir = join(packageDir, target.slice(0, star));
  if (!existsSync(dir) || !statSync(dir).isDirectory())
    return `default ${target}: no directory before the *`;
  return null;
}

/** The sources an entrance may hand out: under `app/`, or an `edition-web-*.ts` ledger beside it. */
const ENTRANCE_SOURCE = /^\.\/(?:app\/.+\.tsx?|edition-web-[^/]+\.ts)$/;

/** The route modules, whose declarations carry React Router's typegen output. */
const ROUTE_MODULE = /^\.\/app\/(?:routes\/|layouts\/|root\.)/;

/** A directory under `app/` with at least one segment: `./app/` itself holds `root.tsx` and the route directories. */
const ENTRANCE_PATTERN_DIRECTORY = /^\.\/app\/[^/]+\//;

/** The route modules' directories, as the first segment under `app/`. */
const ROUTE_DIRECTORY = /^\.\/app\/(?:routes|layouts)\//;

/** A TypeScript or JavaScript source, which a pattern entrance never hands out. */
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;

/** The first source file under `dir`, relative to it, or `null`. */
function sourceFileUnder(dir) {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && SOURCE_FILE.test(entry.name))
      return relative(dir, join(entry.parentPath, entry.name));
  }
  return null;
}

/**
 * Why an entrance entry's `default` is not a source of the app — `null` when
 * it is one: a file under `app/` or an `edition-web-*.ts` ledger, not a test,
 * not a route module. A pattern entry's `default` is judged by the path before
 * its `*`: written as Node reads it, a directory under `app/` with a segment
 * of its own, not a route module's, with no test in the target's spelling and
 * no TypeScript or JavaScript source under it — `*` crosses `/`, so `./app/*`
 * would hand out
 * the route table whole and `./app/components/ui/*` the tests. An object entry
 * carries no condition but `types` and `default`, because Node would read an
 * `import` condition first.
 */
export function entranceDefaultViolation(packageDir, manifest, entry) {
  const target = defaultOfEntry(manifest, entry);
  if (target === null) return "has no default";
  // Node matches an object entry's conditions in key order, and an ESM import
  // meets `import` before `default`; the only conditions an entrance carries
  // are the two this guard reads.
  const exported = manifest.exports[entry];
  if (typeof exported === "object") {
    const conditions = Object.keys(exported).filter((key) => key !== "types" && key !== "default");
    if (conditions.length > 0)
      return `carries conditions other than types and default (${conditions.join(", ")})`;
  }
  if (isPatternEntry(entry)) {
    const star = target.indexOf("*");
    if (star < 0) return `default ${target} carries no *`;
    const directory = target.slice(0, star);
    // Node normalises the target before it reads it, so a `.` or `..` segment
    // or a doubled slash is judged on the path Node would read.
    if (directory !== "./" && `./${posix.normalize(directory)}` !== directory)
      return `default ${target} is not written as Node reads it`;
    if (!ENTRANCE_PATTERN_DIRECTORY.test(directory))
      return `default ${target} is not a directory under app/`;
    if (ROUTE_DIRECTORY.test(directory)) return `default ${target} is a route module's directory`;
    if (target.includes(".test.")) return `default ${target} is a test`;
    const dir = join(packageDir, directory);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return null; // the `source` rule's
    const source = sourceFileUnder(dir);
    if (source !== null)
      return `default ${target} hands out TypeScript or JavaScript sources (${source})`;
    return null;
  }
  if (!ENTRANCE_SOURCE.test(target))
    return `default ${target} is outside app/ and the edition-web-*.ts ledgers`;
  if (target.includes(".test.")) return `default ${target} is a test`;
  if (ROUTE_MODULE.test(target)) return `default ${target} is a route module`;
  if (!existsSync(join(packageDir, target))) return `default ${target} is not a file`;
  return null;
}

/**
 * The names each of `files` exports, as the checker resolves them —
 * `export *` followed, types and values alike. One program for all files.
 */
export function exportedNames(files) {
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    resolveJsonModule: true,
    skipLibCheck: true,
    noEmit: true,
  });
  const checker = program.getTypeChecker();
  const out = new Map();
  for (const file of files) {
    const source = program.getSourceFile(file);
    if (source === undefined) throw new Error(`ee-consumed-api: ${file} did not enter the program`);
    const symbol = checker.getSymbolAtLocation(source);
    const names =
      symbol === undefined
        ? []
        : checker.getExportsOfModule(symbol).map((exported) => exported.name);
    out.set(file, new Set(names));
  }
  return out;
}

export function readList(root) {
  return JSON.parse(readFileSync(join(root, CONSUMED_API_FILE), "utf8"));
}

/**
 * Every violation in `root`, as `{ rule, detail }`; `[]` is green. `floors`
 * is the test-only seam: the real run pins the eight packages, the count and
 * the entrance package.
 */
export function checkConsumedApi(root, { floors = DEFAULT_FLOORS } = {}) {
  const { entrances = [] } = floors;
  const violations = [];
  const list = readList(root);
  const packages = workspacePackages(root);
  const listed = Object.keys(list).sort();
  if (JSON.stringify(listed) !== JSON.stringify([...floors.packages].sort())) {
    violations.push({
      rule: "packages",
      detail: `the list names ${listed.join(", ")}; the pinned set is ${floors.packages.join(", ")}`,
    });
  }
  const wanted = []; // { pkg, entry, names, file }
  let total = 0;
  for (const [pkg, entries] of Object.entries(list)) {
    const found = packages.get(pkg);
    if (found === undefined) {
      violations.push({ rule: "package-missing", detail: `${pkg} is not a workspace package` });
      continue;
    }
    const entrance = entrances.includes(pkg);
    if (entrance) {
      for (const key of Object.keys(found.manifest.exports ?? {})) {
        if (key === "./package.json" || Object.hasOwn(entries, key)) continue;
        violations.push({
          rule: "unlisted",
          detail: `${pkg}#${key}: an entrance the list does not carry`,
        });
      }
    }
    for (const [entry, names] of Object.entries(entries)) {
      if (!Array.isArray(names) || names.some((name) => typeof name !== "string")) {
        violations.push({
          rule: "shape",
          detail: `${pkg}#${entry}: names must be an array of strings`,
        });
        continue;
      }
      if (isPatternEntry(entry) && names.length > 0) {
        violations.push({
          rule: "shape",
          detail: `${pkg}#${entry}: a pattern entry publishes no names; the list carries []`,
        });
        continue;
      }
      if (JSON.stringify(names) !== JSON.stringify([...new Set(names)].sort())) {
        violations.push({ rule: "sorted", detail: `${pkg}#${entry}: names are sorted and unique` });
      }
      total += names.length;
      if (found.manifest.exports?.[entry] === undefined) {
        violations.push({
          rule: "entry",
          detail: `${pkg}#${entry}: not a key of the package's exports`,
        });
        continue;
      }
      if (entrance) {
        const reason = entranceDefaultViolation(found.dir, found.manifest, entry);
        if (reason !== null) {
          violations.push({ rule: "default", detail: `${pkg}#${entry}: ${reason}` });
          continue;
        }
      }
      if (isPatternEntry(entry)) {
        const reason = patternDirectoryViolation(found.dir, found.manifest, entry);
        if (reason !== null)
          violations.push({ rule: "source", detail: `${pkg}#${entry}: ${reason}` });
        continue;
      }
      const file = sourceOfEntry(found.dir, found.manifest, entry);
      if (file === null) {
        violations.push({
          rule: "source",
          detail: `${pkg}#${entry}: no source mirror of exports.types`,
        });
        continue;
      }
      wanted.push({ pkg, entry, names, file });
    }
  }
  if (total < floors.names) {
    violations.push({
      rule: "floor",
      detail: `${total} names listed; the floor is ${floors.names}`,
    });
  }
  const exported = exportedNames([...new Set(wanted.map((w) => w.file))]);
  for (const { pkg, entry, names, file } of wanted) {
    const published = exported.get(file);
    for (const name of names) {
      if (!published.has(name)) {
        violations.push({
          rule: "missing",
          detail: `${pkg}#${entry}: ${name} (not exported by ${relative(root, file)})`,
        });
      }
    }
  }
  return violations;
}

function main() {
  const root = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "..");
  const violations = checkConsumedApi(root);
  if (violations.length === 0) {
    process.stdout.write("ee-consumed-api: every listed name is published.\n");
    return 0;
  }
  for (const { rule, detail } of violations)
    process.stderr.write(`ee-consumed-api [${rule}]: ${detail}\n`);
  return 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main();
}
