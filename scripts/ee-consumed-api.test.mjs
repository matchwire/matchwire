import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CONSUMED_API_FILE,
  CONSUMED_PACKAGES,
  checkConsumedApi,
  DEFAULT_FLOORS,
  defaultOfEntry,
  ENTRANCE_PACKAGES,
  entranceDefaultViolation,
  exportedNames,
  isPatternEntry,
  NAME_FLOOR,
  patternDirectoryViolation,
  readList,
  sourceOfEntry,
  workspacePackages,
} from "./ee-consumed-api.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const rules = (violations) => violations.map((v) => v.rule).sort();

/** A fixture tree root this test owns, removed after the test. */
function makeRoot(t) {
  const parent = mkdtempSync(join(tmpdir(), "ee-consumed-api-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "tree");
  const write = (rel, text) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  return { root, write };
}

/** A fixture tree with one package `@fixture/pkg` whose barrel re-exports, stars and declares. */
function makeTree(t, { barrel, list }) {
  const { root, write } = makeRoot(t);
  write(
    "packages/pkg/package.json",
    JSON.stringify({
      name: "@fixture/pkg",
      exports: {
        ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
        "./built-only": { types: "./dist/built-only.d.ts", import: "./dist/built-only.js" },
      },
    }),
  );
  write("packages/pkg/src/x.ts", "export const a = 1;\nexport const unlisted = 2;\n");
  write("packages/pkg/src/y.ts", "export const b = 2;\nexport function c() {}\n");
  write("packages/pkg/src/t.ts", "export interface T { k: number }\n");
  write("packages/pkg/src/index.ts", barrel);
  write(CONSUMED_API_FILE, `${JSON.stringify(list, null, 2)}\n`);
  return root;
}

const BARREL = 'export { a } from "./x";\nexport * from "./y";\nexport type { T } from "./t";\n';
const FIXTURE_FLOORS = { packages: ["@fixture/pkg"], names: 1 };
const check = (root, floors = FIXTURE_FLOORS) => checkConsumedApi(root, { floors });

/** An entry of the web form: the declaration beside the source the entry hands out. */
const webEntry = (source) => ({
  types: `./dist-types/${source.slice(2).replace(/\.tsx?$/, "")}.d.ts`,
  default: source,
});

/** The entrance form, green as written. */
const WEB_EXPORTS = {
  "./components/ui/button": webEntry("./app/components/ui/button.tsx"),
  "./lib/cn": webEntry("./app/lib/cn.ts"),
  "./edition-web-routes": webEntry("./edition-web-routes.ts"),
  "./locales/*": "./app/locales/*",
  "./package.json": "./package.json",
};
const WEB_LIST = {
  "@fixture/web": {
    "./components/ui/button": ["Button", "buttonVariants"],
    "./edition-web-routes": ["readEditionWebRoutes"],
    "./lib/cn": ["cn"],
    "./locales/*": [],
  },
};
const WEB_FLOORS = { packages: ["@fixture/web"], names: 1, entrances: ["@fixture/web"] };

/**
 * A fixture tree with one app `@fixture/web` under apps/ in the entrance form:
 * a `.tsx` component with a test beside it, a `.ts` helper, a ledger at the
 * package root, a catalog directory and a route module nothing may hand out.
 */
function makeWebTree(t, { exports = WEB_EXPORTS, list = WEB_LIST } = {}) {
  const { root, write } = makeRoot(t);
  write("apps/web/package.json", JSON.stringify({ name: "@fixture/web", exports }));
  write(
    "apps/web/app/components/ui/button.tsx",
    'import { cn } from "../../lib/cn";\nexport const buttonVariants = { primary: "p" };\nexport function Button({ label }: { label: string }) {\n  return <button type="button" className={cn("b")}>{label}</button>;\n}\n',
  );
  write(
    "apps/web/app/components/ui/button.test.tsx",
    'export const Button = () => <button type="button" />;\n',
  );
  write(
    "apps/web/app/lib/cn.ts",
    "export function cn(...parts: string[]) { return parts.join(' '); }\n",
  );
  write(
    "apps/web/edition-web-routes.ts",
    "export function readEditionWebRoutes() { return []; }\n",
  );
  write("apps/web/app/locales/ja/intent.json", "{}\n");
  write(
    "apps/web/app/routes/sample-page.tsx",
    "export default function SamplePage() { return <main />; }\n",
  );
  write(CONSUMED_API_FILE, `${JSON.stringify(list, null, 2)}\n`);
  return root;
}

/** `WEB_EXPORTS` with one entry replaced or, with `undefined`, removed. */
function webExports(entry, target) {
  const out = { ...WEB_EXPORTS };
  if (target === undefined) delete out[entry];
  else out[entry] = target;
  return out;
}

/** `WEB_LIST` with one entry replaced or, with `undefined`, removed. */
function webList(entry, names) {
  const entries = { ...WEB_LIST["@fixture/web"] };
  if (names === undefined) delete entries[entry];
  else entries[entry] = names;
  return { "@fixture/web": entries };
}

// --- SHAPE ---------------------------------------------------------------------------------

test("SHAPE: the package set, the entrance packages and the floors are pinned by identity", () => {
  assert.deepEqual(CONSUMED_PACKAGES, [
    "@matchwire/db",
    "@matchwire/edition",
    "@matchwire/jobs",
    "@matchwire/mail",
    "@matchwire/mcp",
    "@matchwire/rag",
    "@matchwire/schema",
    "@matchwire/web",
  ]);
  assert.deepEqual(ENTRANCE_PACKAGES, ["@matchwire/web"]);
  assert.equal(NAME_FLOOR, 373);
  assert.deepEqual(DEFAULT_FLOORS, {
    packages: CONSUMED_PACKAGES,
    names: NAME_FLOOR,
    entrances: ENTRANCE_PACKAGES,
  });
});

test("SHAPE: exports.types is mirrored from dist/ to src/, and only when the mirror is a file", (t) => {
  const root = makeTree(t, { barrel: BARREL, list: {} });
  const manifest = {
    exports: {
      ".": { types: "./dist/index.d.ts" },
      "./built-only": { types: "./dist/built-only.d.ts" },
      "./no-types": { import: "./dist/x.js" },
      "./string": "./dist/x.js",
    },
  };
  const dir = join(root, "packages/pkg");
  assert.equal(sourceOfEntry(dir, manifest, "."), join(dir, "src/index.ts"));
  assert.equal(sourceOfEntry(dir, manifest, "./built-only"), null);
  assert.equal(sourceOfEntry(dir, manifest, "./no-types"), null);
  assert.equal(sourceOfEntry(dir, manifest, "./string"), null);
  assert.equal(sourceOfEntry(dir, manifest, "./absent"), null);
});

test("SHAPE: exports.types is mirrored from dist-types/ to the .ts or .tsx source at the package root", (t) => {
  const root = makeWebTree(t);
  const dir = join(root, "apps/web");
  const manifest = { exports: { ...WEB_EXPORTS, "./gone": webEntry("./app/lib/gone.ts") } };
  assert.equal(
    sourceOfEntry(dir, manifest, "./components/ui/button"),
    join(dir, "app/components/ui/button.tsx"),
  );
  assert.equal(sourceOfEntry(dir, manifest, "./lib/cn"), join(dir, "app/lib/cn.ts"));
  assert.equal(
    sourceOfEntry(dir, manifest, "./edition-web-routes"),
    join(dir, "edition-web-routes.ts"),
  );
  assert.equal(sourceOfEntry(dir, manifest, "./gone"), null);
  assert.equal(sourceOfEntry(dir, manifest, "./locales/*"), null);
  assert.equal(sourceOfEntry(dir, manifest, "./package.json"), null);
});

test("SHAPE: a pattern entry is a key with *, and default reads both forms exports writes", () => {
  assert.equal(isPatternEntry("./locales/*"), true);
  assert.equal(isPatternEntry("./lib/cn"), false);
  const manifest = { exports: WEB_EXPORTS };
  assert.equal(defaultOfEntry(manifest, "./locales/*"), "./app/locales/*");
  assert.equal(defaultOfEntry(manifest, "./lib/cn"), "./app/lib/cn.ts");
  assert.equal(defaultOfEntry({ exports: { ".": { import: "./dist/index.js" } } }, "."), null);
  assert.equal(defaultOfEntry(manifest, "./absent"), null);
});

test("SHAPE: workspace packages are read from packages/ and apps/ alike", (t) => {
  const root = makeWebTree(t);
  const { write } = { write: (rel, text) => writeFileSync(join(root, rel), text) };
  mkdirSync(join(root, "packages/pkg"), { recursive: true });
  write("packages/pkg/package.json", JSON.stringify({ name: "@fixture/pkg" }));
  assert.deepEqual([...workspacePackages(root).keys()].sort(), ["@fixture/pkg", "@fixture/web"]);
  assert.equal(workspacePackages(root).get("@fixture/web").dir, join(root, "apps/web"));
});

// --- READER: the checker sees through export * -------------------------------------------

test("READER: a re-exported name, a starred name, a declared function and a type are all found", (t) => {
  const root = makeTree(t, { barrel: BARREL, list: {} });
  const file = join(root, "packages/pkg/src/index.ts");
  const names = exportedNames([file]).get(file);
  assert.deepEqual([...names].sort(), ["T", "a", "b", "c"]);
});

test("READER: a .tsx component's names are read with JSX on", (t) => {
  const root = makeWebTree(t);
  const file = join(root, "apps/web/app/components/ui/button.tsx");
  assert.deepEqual([...exportedNames([file]).get(file)].sort(), ["Button", "buttonVariants"]);
});

// --- GATE: the real tree ------------------------------------------------------------------

test("GATE: the real list is green, names eight packages and clears the floor", () => {
  assert.deepEqual(checkConsumedApi(REPO_ROOT), []);
  const list = readList(REPO_ROOT);
  assert.deepEqual(Object.keys(list).sort(), CONSUMED_PACKAGES);
  let total = 0;
  for (const entries of Object.values(list))
    for (const names of Object.values(entries)) total += names.length;
  assert.ok(total >= NAME_FLOOR, `${total} names listed, floor ${NAME_FLOOR}`);
});

test("GATE: the web app's list carries every key of its exports but ./package.json, read independently", () => {
  const web = workspacePackages(REPO_ROOT).get("@matchwire/web");
  const keys = Object.keys(web.manifest.exports).filter((key) => key !== "./package.json");
  assert.deepEqual(Object.keys(readList(REPO_ROOT)["@matchwire/web"]).sort(), keys.sort());
  // Not vacuous: the module entrances and the catalog pattern.
  assert.ok(keys.length >= 51, `${keys.length} entrances`);
  assert.deepEqual(readList(REPO_ROOT)["@matchwire/web"]["./locales/*"], []);
});

// --- PLANTINGS: each escape goes red -----------------------------------------------------

test("PLANTING: a listed name the barrel no longer publishes is a violation naming it", (t) => {
  const root = makeTree(t, {
    barrel: BARREL,
    list: { "@fixture/pkg": { ".": ["T", "a", "b", "c", "gone"] } },
  });
  const violations = check(root);
  assert.deepEqual(rules(violations), ["missing"]);
  assert.match(violations[0].detail, /@fixture\/pkg#\.: gone/);
});

test("PLANTING: a name reached only through export * is found, so removing the star is the red", (t) => {
  const list = { "@fixture/pkg": { ".": ["a", "b"] } };
  assert.deepEqual(check(makeTree(t, { barrel: BARREL, list })), []);
  const without = makeTree(t, { barrel: 'export { a } from "./x";\n', list });
  assert.deepEqual(rules(check(without)), ["missing"]);
  assert.match(check(without)[0].detail, /: b /);
});

test("PLANTING: an entry that is not in exports, and one whose source has no mirror", (t) => {
  const root = makeTree(t, {
    barrel: BARREL,
    list: { "@fixture/pkg": { ".": ["a"], "./absent": ["a"], "./built-only": ["a"] } },
  });
  assert.deepEqual(rules(check(root)), ["entry", "source"]);
});

test("PLANTING: the floors — a package set that differs, a count under the floor, an unsorted array", (t) => {
  const root = makeTree(t, { barrel: BARREL, list: { "@fixture/pkg": { ".": ["b", "a"] } } });
  assert.deepEqual(rules(check(root, { packages: ["@fixture/pkg", "@fixture/other"], names: 3 })), [
    "floor",
    "packages",
    "sorted",
  ]);
});

test("PLANTING: a listed package that is not in the workspace", (t) => {
  const root = makeTree(t, { barrel: BARREL, list: { "@fixture/nope": { ".": ["a"] } } });
  assert.deepEqual(rules(check(root, { packages: ["@fixture/nope"], names: 0 })), [
    "package-missing",
  ]);
});

// --- PLANTINGS in the entrance form --------------------------------------------------------

test("PLANTING (web): the entrance form as written is green, ./package.json unlisted", (t) => {
  assert.deepEqual(check(makeWebTree(t), WEB_FLOORS), []);
});

test("PLANTING (web): an entry removed from exports is red as `entry`; one removed from the list as `unlisted`", (t) => {
  const fromExports = check(
    makeWebTree(t, { exports: webExports("./lib/cn", undefined) }),
    WEB_FLOORS,
  );
  assert.deepEqual(rules(fromExports), ["entry"]);
  assert.match(fromExports[0].detail, /@fixture\/web#\.\/lib\/cn/);
  const fromList = check(makeWebTree(t, { list: webList("./lib/cn", undefined) }), WEB_FLOORS);
  assert.deepEqual(rules(fromList), ["unlisted"]);
  assert.match(fromList[0].detail, /@fixture\/web#\.\/lib\/cn/);
  // The floor is the entrance package's alone: a library package keeps unlisted entries.
  assert.deepEqual(
    check(makeWebTree(t, { list: webList("./lib/cn", undefined) }), {
      ...WEB_FLOORS,
      entrances: [],
    }),
    [],
  );
});

test("PLANTING (web): a default that is a test, a route module, a file outside app/ or no file is red as `default`", (t) => {
  for (const [target, reason] of [
    ["./app/components/ui/button.test.tsx", /is a test/],
    ["./app/routes/sample-page.tsx", /is a route module/],
    ["./app/layouts/staff-shell.tsx", /is a route module/],
    ["./app/root.tsx", /is a route module/],
    ["./vite.config.ts", /outside app\//],
    ["./app/components/ui/gone.tsx", /is not a file/],
  ]) {
    const root = makeWebTree(t, {
      exports: webExports("./components/ui/button", webEntry(target)),
    });
    const violations = check(root, WEB_FLOORS);
    assert.deepEqual(rules(violations), ["default"], target);
    assert.match(violations[0].detail, reason, target);
  }
  // An entry without a default at all.
  const noDefault = check(
    makeWebTree(t, {
      exports: webExports("./components/ui/button", {
        types: "./dist-types/app/components/ui/button.d.ts",
      }),
    }),
    WEB_FLOORS,
  );
  assert.deepEqual(rules(noDefault), ["default"]);
  assert.match(noDefault[0].detail, /has no default/);
  // The entry as the fixture writes it is clean.
  assert.equal(
    entranceDefaultViolation(
      join(makeWebTree(t), "apps/web"),
      { exports: WEB_EXPORTS },
      "./lib/cn",
    ),
    null,
  );
});

test("PLANTING (web): a pattern entry with names is red as `shape`; one whose directory is missing as `source`", (t) => {
  const named = check(makeWebTree(t, { list: webList("./locales/*", ["ja"]) }), WEB_FLOORS);
  assert.deepEqual(rules(named), ["shape"]);
  assert.match(named[0].detail, /pattern entry publishes no names/);
  const root = makeWebTree(t, { exports: webExports("./locales/*", "./app/catalogs/*") });
  const missing = check(root, WEB_FLOORS);
  assert.deepEqual(rules(missing), ["source"]);
  assert.match(missing[0].detail, /no directory before the \*/);
  assert.equal(
    patternDirectoryViolation(join(root, "apps/web"), { exports: WEB_EXPORTS }, "./locales/*"),
    null,
  );
  assert.match(
    patternDirectoryViolation(
      join(root, "apps/web"),
      { exports: { "./locales/*": "./app/locales/ja" } },
      "./locales/*",
    ),
    /carries no \*/,
  );
});

test("PLANTING (web): a pattern whose directory is app/ itself, a route module's, unnormalised, a test's or holds a source is red as `default`", (t) => {
  for (const [target, reason] of [
    ["./app/routes/*", /is a route module's directory/],
    ["./app/layouts/*", /is a route module's directory/],
    ["./*", /not a directory under app\//],
    ["./app/*", /not a directory under app\//],
    ["./app/*.tsx", /not a directory under app\//],
    ["./app//routes/*", /not written as Node reads it/],
    ["./app/./locales/*", /not written as Node reads it/],
    ["./app/../app/locales/*", /not written as Node reads it/],
    ["./app/components/ui/*.test.tsx", /is a test/],
    [
      "./app/components/ui/*",
      /hands out TypeScript or JavaScript sources \(button(?:\.test)?\.tsx\)/,
    ],
    ["./app/locales", /carries no \*/],
  ]) {
    const root = makeWebTree(t, { exports: webExports("./locales/*", target) });
    const violations = check(root, WEB_FLOORS);
    assert.deepEqual(rules(violations), ["default"], target);
    assert.match(violations[0].detail, reason, target);
  }
  // Outside an entrance package the pattern is held only to its directory existing.
  assert.deepEqual(
    check(makeWebTree(t, { exports: webExports("./locales/*", "./app/routes/*") }), {
      ...WEB_FLOORS,
      entrances: [],
    }),
    [],
  );
});

test("PLANTING (web): an entry carrying a condition Node reads before default is red as `default`", (t) => {
  // An ESM import meets `import` before `default`, so a route module behind
  // `import` would be handed out while the guard reads `default`.
  const module = check(
    makeWebTree(t, {
      exports: webExports("./lib/cn", {
        types: "./dist-types/app/lib/cn.d.ts",
        import: "./app/routes/sample-page.tsx",
        default: "./app/lib/cn.ts",
      }),
    }),
    WEB_FLOORS,
  );
  assert.deepEqual(rules(module), ["default"]);
  assert.match(module[0].detail, /conditions other than types and default \(import\)/);
  const pattern = check(
    makeWebTree(t, {
      exports: webExports("./locales/*", { import: "./app/routes/*", default: "./app/locales/*" }),
    }),
    WEB_FLOORS,
  );
  assert.deepEqual(rules(pattern), ["default"]);
  assert.match(pattern[0].detail, /conditions other than types and default \(import\)/);
});

test("PLANTING (web): a listed name the .tsx source does not export is red as `missing`", (t) => {
  const root = makeWebTree(t, {
    list: webList("./components/ui/button", ["Button", "Buttonn", "buttonVariants"]),
  });
  const violations = check(root, WEB_FLOORS);
  assert.deepEqual(rules(violations), ["missing"]);
  assert.match(
    violations[0].detail,
    /Buttonn \(not exported by apps\/web\/app\/components\/ui\/button\.tsx\)/,
  );
});
