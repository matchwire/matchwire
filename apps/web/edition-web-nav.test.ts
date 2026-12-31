import { readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { WebNavSeatDeclaration, WebRouteContribution } from "@matchwire/edition";
import {
  oneWebCatalog,
  oneWebNavItem,
  oneWebRoute,
  testEeNavSeat,
} from "@matchwire/edition/testing";
import ts from "typescript";
import { build, type Plugin, type Rollup } from "vite";
import { describe, expect, it, vi } from "vitest";
import {
  EDITION_WEB_NAV_FUNCTIONS_FILE,
  EDITION_WEB_NAV_PLUGIN,
  EDITION_WEB_NAV_TABLE_FILE,
  EDITION_WEB_NAV_TEST_ID_FORM,
  type EditionWebNavItem,
  type EditionWebNavRules,
  editionWebNavFunctionsSource,
  editionWebNavPlugin,
  editionWebNavTableSource,
  readEditionWebNavItems,
} from "./edition-web-nav";

const fixture = (name: string): string =>
  fileURLToPath(new URL(`./app/testing/${name}`, import.meta.url));

const ROUTE_FILE = fixture("edition-web-route-fixture.tsx");
const VISIBLE_FILE = fixture("edition-web-nav-visible-fixture.server.ts");
const MODULE = "test-ee-web-module";
const LOCALES = ["en", "ja"];

/** The bundle's own routes the reads below are held against: two staff pages under the seat, and others. */
const ROUTES: readonly WebRouteContribution[] = [
  { ...oneWebRoute(ROUTE_FILE), id: "test-ee-nav", path: "test-ee/nav", shell: "staff" },
  { ...oneWebRoute(ROUTE_FILE), id: "test-ee-second", path: "test-ee/second", shell: "staff" },
  { ...oneWebRoute(ROUTE_FILE), id: "test-ee-candidate", path: "test-ee/mine", shell: "candidate" },
  { ...oneWebRoute(ROUTE_FILE), id: "test-ee-outside", path: "test-ee/nav/x" },
  { ...oneWebRoute(ROUTE_FILE), id: "test-ee-param", path: "test-ee/:id", shell: "staff" },
  { ...oneWebRoute(ROUTE_FILE), id: "test-ee-splat", path: "test-ee/files/*", shell: "staff" },
  { ...oneWebRoute(ROUTE_FILE), id: "test-ee-elsewhere", path: "elsewhere/nav", shell: "staff" },
];

/** The bundle's own catalogs: `testEeCatalog` with `word`, and one with a nested key and a hole. */
const CATALOGS = [
  oneWebCatalog(LOCALES),
  {
    namespace: "testEeNested",
    locales: {
      en: { nav: { page: "Page", only: "English only" }, count: 3 },
      ja: { nav: { page: "ページ" }, count: 3 },
    },
  },
];

const RULES: EditionWebNavRules = { seats: [testEeNavSeat], routes: ROUTES, catalogs: CATALOGS };

/** An import seam that answers with `navItems` and remembers what it was asked for. */
function moduleWith(navItems: unknown) {
  return vi.fn(async (_specifier: string) => ({ navItems }));
}

function read(navItems: unknown, rules: EditionWebNavRules = RULES) {
  return readEditionWebNavItems(
    { MW_EE_WEB_MODULE: MODULE },
    { ...rules, importModule: moduleWith(navItems) },
  );
}

const FIELDS = { route: "test-ee-nav", label: "testEeCatalog:word", testId: "org-nav-test-ee" };
const fake = () => oneWebNavItem(testEeNavSeat, FIELDS);
const visibleFake = () => oneWebNavItem(testEeNavSeat, { ...FIELDS, visible: VISIBLE_FILE });
const second = () =>
  oneWebNavItem(testEeNavSeat, {
    route: "test-ee-second",
    label: "testEeNested:nav.page",
    testId: "org-nav-test-ee-second",
  });

describe("readEditionWebNavItems", () => {
  it.each([
    ["unset", {}],
    ["empty", { MW_EE_WEB_MODULE: "" }],
  ])("%s: answers no items and imports nothing", async (_name, env) => {
    const importModule = moduleWith([fake()]);
    expect(await readEditionWebNavItems(env, { ...RULES, importModule })).toEqual([]);
    expect(importModule).not.toHaveBeenCalled();
  });

  it("imports the variable's value verbatim and answers the module's one item with its `to`", async () => {
    const entry = fake();
    const importModule = moduleWith([entry]);
    const specifier = "file:///somewhere/else/../test-ee-web.mjs?x=1";
    const items = await readEditionWebNavItems(
      { MW_EE_WEB_MODULE: specifier },
      { ...RULES, importModule },
    );
    expect(importModule.mock.calls).toEqual([[specifier]]);
    expect(items).toStrictEqual([
      {
        seat: "test-ee.nav",
        route: "test-ee-nav",
        to: "/test-ee/nav",
        label: "testEeCatalog:word",
        testId: "org-nav-test-ee",
      },
    ]);
    // A copy, so nothing the module does to its own object later reaches the build.
    expect(items[0]).not.toBe(entry);
    expect(Object.getPrototypeOf(items[0])).toBe(Object.prototype);
  });

  it("keeps `visible` and the order the module lists, and follows a nested key", async () => {
    expect(await read([second(), visibleFake()])).toStrictEqual([
      { ...second(), to: "/test-ee/second" },
      { ...visibleFake(), to: "/test-ee/nav" },
    ]);
  });

  it("a module that cannot be imported: names the variable and the specifier, keeps the cause", async () => {
    const cause = new Error("Cannot find module");
    const attempt = readEditionWebNavItems(
      { MW_EE_WEB_MODULE: "test-ee-not-there" },
      { ...RULES, importModule: () => Promise.reject(cause) },
    );
    await expect(attempt).rejects.toThrow(
      'MW_EE_WEB_MODULE is set but its module could not be imported (specifier: "test-ee-not-there")',
    );
    await expect(attempt).rejects.toHaveProperty("cause", cause);
  });

  it.each([
    ["no export", undefined],
    ["an object", { 0: fake(), length: 1 }],
    ["a string", "test-ee.nav"],
  ])("refuses `navItems` that is not an array: %s", async (_name, navItems) => {
    await expect(read(navItems)).rejects.toThrow(/MW_EE_WEB_MODULE .*`navItems` is not an array/);
  });

  it("answers no items for a module that lists none", async () => {
    expect(await read([])).toEqual([]);
  });

  it("refuses a module that has no exports object at all", async () => {
    const attempt = readEditionWebNavItems(
      { MW_EE_WEB_MODULE: MODULE },
      { ...RULES, importModule: async () => null },
    );
    await expect(attempt).rejects.toThrow("`navItems` is not an array");
  });
});

describe("a malformed entry refuses the bundle, naming where", () => {
  it.each([
    ["null", null],
    ["a string", "test-ee.nav"],
    ["a number", 7],
    ["an array", [fake()]],
  ])("an entry that is %s", async (_name, entry) => {
    const refusal = read([fake(), entry]);
    await expect(refusal).rejects.toThrow("MW_EE_WEB_MODULE");
    await expect(refusal).rejects.toThrow("a malformed entry (item 1)");
  });

  it("a hole in the array", async () => {
    // biome-ignore lint/suspicious/noSparseArray: the hole is the case.
    await expect(read([fake(), , fake()])).rejects.toThrow("a malformed entry (item 1)");
  });

  const DIRECTORY = dirname(VISIBLE_FILE);
  it.each([
    ["seat missing", { ...FIELDS }, "seat"],
    ["seat empty", { ...fake(), seat: "" }, "seat"],
    ["seat an object", { ...fake(), seat: testEeNavSeat }, "seat"],
    ["route missing", { seat: "test-ee.nav", label: FIELDS.label, testId: FIELDS.testId }, "route"],
    ["route a number", { ...fake(), route: 7 }, "route"],
    ["label missing", { seat: "test-ee.nav", route: FIELDS.route, testId: FIELDS.testId }, "label"],
    ["label null", { ...fake(), label: null }, "label"],
    ["testId missing", { seat: "test-ee.nav", route: FIELDS.route, label: FIELDS.label }, "testId"],
    ["testId empty", { ...fake(), testId: "" }, "testId"],
    ["visible relative", { ...fake(), visible: "app/testing/x.server.ts" }, "visible"],
    ["visible not there", { ...fake(), visible: `${VISIBLE_FILE}.is-not-there` }, "visible"],
    ["visible a directory", { ...fake(), visible: DIRECTORY }, "visible"],
    ["visible a function", { ...fake(), visible: () => true }, "visible"],
    ["visible null", { ...fake(), visible: null }, "visible"],
    ["a misspelt field", { ...fake(), testid: "x" }, "testid"],
    ["a field no item has", { ...fake(), after: "org-nav-profile" }, "after"],
    ["a position", { ...fake(), position: 2 }, "position"],
  ])("an entry with %s", async (_name, entry, field) => {
    const refusal = read([second(), entry]);
    await expect(refusal).rejects.toThrow("MW_EE_WEB_MODULE");
    await expect(refusal).rejects.toThrow("item 1");
    await expect(refusal).rejects.toThrow(`\`${field}\``);
  });

  it.each(["Org-Nav", "1nav", "org_nav", "org nav", "-org-nav"])(
    "refuses the malformed test id %j",
    async (testId) => {
      // Not vacuous: the form does refuse it, and takes the fakes'.
      expect(EDITION_WEB_NAV_TEST_ID_FORM.test(testId)).toBe(false);
      expect(EDITION_WEB_NAV_TEST_ID_FORM.test(FIELDS.testId)).toBe(true);
      await expect(read([{ ...fake(), testId }])).rejects.toThrow(
        `a malformed \`testId\` (item 0, "test-ee-nav": ${JSON.stringify(testId)})`,
      );
    },
  );

  it("returns none of a refused bundle, the well-formed entries included", async () => {
    let returned: unknown = "nothing was returned";
    try {
      returned = await read([fake(), { ...second(), testId: "" }]);
    } catch {
      // The refusal itself is pinned above; here only what came back matters.
    }
    expect(returned).toBe("nothing was returned");
  });

  it("reads each field a single time, and returns the values it checked", async () => {
    const reads: Record<string, number> = {};
    const entry = new Proxy(visibleFake(), {
      get(target, field, receiver) {
        if (typeof field === "string") reads[field] = (reads[field] ?? 0) + 1;
        return Reflect.get(target, field, receiver);
      },
    });
    expect(await read([entry])).toStrictEqual([{ ...visibleFake(), to: "/test-ee/nav" }]);
    expect(reads).toStrictEqual({ seat: 1, route: 1, label: 1, testId: 1, visible: 1 });
  });
});

describe("an item goes to a declared seat", () => {
  it("refuses an item for a seat the app does not declare, naming it and the declared ones", async () => {
    const refusal = read([fake(), { ...second(), seat: "test-ee.undeclared" }]);
    await expect(refusal).rejects.toThrow(
      'a seat the app does not declare (item 1, "test-ee-second": "test-ee.undeclared")',
    );
    await expect(refusal).rejects.toThrow("test-ee.nav.");
  });

  it("refuses every item when the app declares no seat, and takes the empty bundle", async () => {
    const none = { ...RULES, seats: [] };
    await expect(read([fake()], none)).rejects.toThrow("it declares none");
    expect(await read([], none)).toEqual([]);
  });

  it("refuses a name every object has, which no declaration carries", async () => {
    await expect(read([{ ...fake(), seat: "constructor" }])).rejects.toThrow(
      "a seat the app does not declare",
    );
  });
});

describe("an item leads to one of the module's own staff pages under its seat", () => {
  it("refuses a route the module does not add, naming the module's routes", async () => {
    const refusal = read([{ ...fake(), route: "test-ee-missing" }]);
    await expect(refusal).rejects.toThrow(
      'a route the module does not add (item 0, "test-ee-missing")',
    );
    await expect(refusal).rejects.toThrow("test-ee-nav, test-ee-second");
    await expect(read([fake()], { ...RULES, routes: [] })).rejects.toThrow("it adds none");
  });

  it.each([
    [
      "the candidate shell",
      "test-ee-candidate",
      '(item 0, "test-ee-candidate": shell "candidate")',
    ],
    ["no shell", "test-ee-outside", '(item 0, "test-ee-outside": shell none)'],
  ])("refuses a route in %s", async (_name, route, named) => {
    const refusal = read([{ ...fake(), route }]);
    await expect(refusal).rejects.toThrow("a route outside the staff shell");
    await expect(refusal).rejects.toThrow(named);
  });

  it.each([
    ["a parameter", "test-ee-param", "test-ee/:id"],
    ["a splat", "test-ee-splat", "test-ee/files/*"],
  ])("refuses a route whose path takes %s", async (_name, route, path) => {
    await expect(read([{ ...fake(), route }])).rejects.toThrow(
      `a route whose path takes a parameter or a splat (item 0, "${route}": "${path}")`,
    );
  });

  it("refuses a route outside the seat's `under`", async () => {
    const refusal = read([{ ...fake(), route: "test-ee-elsewhere" }]);
    await expect(refusal).rejects.toThrow(
      'an item whose route is outside its seat (item 0, "test-ee-elsewhere": "elsewhere/nav")',
    );
    await expect(refusal).rejects.toThrow('at "test-ee.nav" leads to a page under "test-ee/"');
  });

  it("refuses two items for one route", async () => {
    await expect(read([fake(), second(), { ...fake(), testId: "org-nav-other" }])).rejects.toThrow(
      'two items for one route (item 2, "test-ee-nav")',
    );
  });

  it("refuses two items under one test id", async () => {
    await expect(read([fake(), { ...second(), testId: FIELDS.testId }])).rejects.toThrow(
      'two items under one `testId` (item 1, "test-ee-second": "org-nav-test-ee")',
    );
  });
});

describe("an item's label is a key of the module's own catalogs, in every language", () => {
  it.each(["word", ":word", "testEeCatalog:", "testEeCatalog:.word", "a:b:c", "test-ee:word"])(
    "refuses the malformed label %j",
    async (label) => {
      await expect(read([{ ...fake(), label }])).rejects.toThrow(
        `a malformed \`label\` (item 0, "test-ee-nav": ${JSON.stringify(label)})`,
      );
    },
  );

  it("refuses a namespace the module does not add, naming the module's namespaces", async () => {
    const refusal = read([{ ...fake(), label: "testEeMissing:word" }]);
    await expect(refusal).rejects.toThrow(
      'a namespace the module does not add (item 0, "test-ee-nav": "testEeMissing")',
    );
    await expect(refusal).rejects.toThrow("testEeCatalog, testEeNested");
    await expect(read([fake()], { ...RULES, catalogs: [] })).rejects.toThrow("it adds none");
  });

  it.each([
    ["a key no language has", "testEeCatalog:other", "en"],
    ["a key one language lacks", "testEeNested:nav.only", "ja"],
    ["a key whose value is not a string", "testEeNested:count", "en"],
    ["a branch, not a leaf", "testEeNested:nav", "en"],
    ["a leaf's own key", "testEeCatalog:word.length", "en"],
    ["a name every object has", "testEeCatalog:constructor", "en"],
  ])("refuses %s", async (_name, label, locale) => {
    const refusal = read([{ ...fake(), label }]);
    await expect(refusal).rejects.toThrow("not a sentence of every language");
    await expect(refusal).rejects.toThrow(`in ${locale})`);
  });
});

describe("the app's own declarations are held to the rule before a bundle is read", () => {
  const readAgainst = (seats: readonly WebNavSeatDeclaration[]) => {
    const importModule = moduleWith([]);
    return {
      importModule,
      attempt: readEditionWebNavItems(
        { MW_EE_WEB_MODULE: MODULE },
        { ...RULES, seats, importModule },
      ),
    };
  };

  it("throws on an id declared twice, and says the mistake is the app's", async () => {
    const { attempt } = readAgainst([testEeNavSeat, { id: "test-ee.nav", under: "x/" }]);
    await expect(attempt).rejects.toThrow(
      'The web app declares the navigation seat "test-ee.nav" twice',
    );
    await expect(attempt).rejects.not.toThrow("The bundle is refused whole");
  });

  it.each(["", "nav", "Test.nav", "test-ee."])("throws on the malformed id %j", async (id) => {
    await expect(readAgainst([{ id, under: "x/" }]).attempt).rejects.toThrow(
      "a navigation seat whose id is malformed",
    );
  });

  it.each(["", "org", "/org/", ":id/", "org/*/", "org//"])(
    "throws on the malformed `under` %j",
    async (under) => {
      await expect(readAgainst([{ id: "a.b", under }]).attempt).rejects.toThrow(
        'the navigation seat "a.b" with a malformed `under`',
      );
    },
  );

  it("does not look at the declarations when the variable is unset", async () => {
    const importModule = moduleWith([]);
    const twice = [testEeNavSeat, testEeNavSeat];
    expect(await readEditionWebNavItems({}, { ...RULES, seats: twice, importModule })).toEqual([]);
  });
});

/**
 * The names a module's source exports, read with TypeScript's own parser. An
 * export in a form a table has no use for is listed as its statement's text,
 * so that it cannot go unseen.
 */
function exportedNames(source: string): string[] {
  const file = ts.createSourceFile("table.ts", source, ts.ScriptTarget.ES2022, true);
  const names: string[] = [];
  for (const statement of file.statements) {
    const exported =
      ts.canHaveModifiers(statement) &&
      ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isVariableStatement(statement) && exported) {
      for (const declaration of statement.declarationList.declarations) {
        names.push(declaration.name.getText(file));
      }
    } else if (exported || ts.isExportAssignment(statement) || ts.isExportDeclaration(statement)) {
      names.push(statement.getText(file));
    }
  }
  return names.sort();
}

const ITEMS: readonly EditionWebNavItem[] = [
  { ...visibleFake(), to: "/test-ee/nav" },
  { ...second(), to: "/test-ee/second" },
];

/** What the plugin's `load` answers for a module id. */
function answerOf(id: string): unknown {
  const { load } = editionWebNavPlugin(ITEMS);
  if (typeof load !== "function") throw new Error("the plugin no longer has a load function");
  return Reflect.apply(load, undefined, [id]);
}

describe("editionWebNavPlugin answers the app's two table files", () => {
  it("is named, and runs before the plugins that would read the files themselves", () => {
    const plugin = editionWebNavPlugin(ITEMS);
    expect(plugin.name).toBe(EDITION_WEB_NAV_PLUGIN);
    expect(plugin.enforce).toBe("pre");
  });

  it("answers the item table with every item as data, `visible` left out, under the file's own export name", () => {
    const answer = answerOf(EDITION_WEB_NAV_TABLE_FILE);
    expect(answer).toBe(editionWebNavTableSource(ITEMS));
    expect(exportedNames(answer as string)).toEqual(
      exportedNames(readFileSync(EDITION_WEB_NAV_TABLE_FILE, "utf8")),
    );
    expect(exportedNames(answer as string)).toEqual(["editionWebNavItems"]);
    expect(answer).toBe(
      "export const editionWebNavItems = [\n" +
        '  {"seat":"test-ee.nav","route":"test-ee-nav","to":"/test-ee/nav","label":"testEeCatalog:word","testId":"org-nav-test-ee"},\n' +
        '  {"seat":"test-ee.nav","route":"test-ee-second","to":"/test-ee/second","label":"testEeNested:nav.page","testId":"org-nav-test-ee-second"},\n' +
        "];\n",
    );
    // The browser's table names no file of the module.
    expect(answer).not.toContain(VISIBLE_FILE);
    expect(answer).not.toContain("import ");
  });

  it("answers the function table with each `visible` by route, under the file's own export name", () => {
    const answer = answerOf(EDITION_WEB_NAV_FUNCTIONS_FILE);
    expect(answer).toBe(editionWebNavFunctionsSource(ITEMS));
    expect(exportedNames(answer as string)).toEqual(
      exportedNames(readFileSync(EDITION_WEB_NAV_FUNCTIONS_FILE, "utf8")),
    );
    expect(answer).toBe(
      `import file0 from ${JSON.stringify(VISIBLE_FILE)};\n` +
        'export const editionWebNavVisibility = {\n  "test-ee-nav": file0,\n};\n',
    );
    // An item without `visible` has no row.
    expect(answer).not.toContain("test-ee-second");
  });

  it("answers the same table however the file's id is suffixed", () => {
    expect(answerOf(`${EDITION_WEB_NAV_TABLE_FILE}?v=1`)).toBe(editionWebNavTableSource(ITEMS));
  });

  it.each([
    ["the file the items are read by", fixture("../../edition-web-nav.ts")],
    ["a `visible` file the function table imports", VISIBLE_FILE],
    ["a file that only begins like the table", `${EDITION_WEB_NAV_TABLE_FILE}x`],
    ["the table's name in another directory", "/elsewhere/app/edition-web-nav-table.ts"],
    ["the fragment table", fixture("../edition-web-fragment-table.ts")],
    ["a virtual module", "\0virtual:edition-web-nav-table"],
  ])("answers nothing for any other file: %s", (_name, id) => {
    expect(answerOf(id)).toBeNull();
  });

  it("an empty bundle's tables are the empty files' equals", () => {
    expect(editionWebNavTableSource([])).toBe("export const editionWebNavItems = [\n];\n");
    expect(editionWebNavFunctionsSource([])).toBe("export const editionWebNavVisibility = {\n};\n");
  });
});

describe("the plugin resolves the function table's imports to the files the items named", () => {
  /** What the plugin's `resolveId` answers for an import of `source` from `importer`. */
  function resolved(plugin: Plugin, source: string, importer: string | undefined): unknown {
    const { resolveId } = plugin;
    if (typeof resolveId !== "function") throw new Error("the plugin no longer resolves ids");
    return Reflect.apply(resolveId, undefined, [source, importer, {}]);
  }

  const plugin = editionWebNavPlugin(ITEMS);

  it("answers a `visible` file imported from the function table with that file's real path", () => {
    expect(resolved(plugin, VISIBLE_FILE, EDITION_WEB_NAV_FUNCTIONS_FILE)).toBe(
      realpathSync.native(VISIBLE_FILE),
    );
    expect(resolved(plugin, VISIBLE_FILE, `${EDITION_WEB_NAV_FUNCTIONS_FILE}?v=1`)).toBe(
      realpathSync.native(VISIBLE_FILE),
    );
  });

  it.each([
    ["a `visible` file imported from the item table", VISIBLE_FILE, EDITION_WEB_NAV_TABLE_FILE],
    ["a `visible` file imported from any other module", VISIBLE_FILE, fixture("../root.tsx")],
    ["a `visible` file with no importer", VISIBLE_FILE, undefined],
    [
      "another file imported from the table",
      fixture("../root.tsx"),
      EDITION_WEB_NAV_FUNCTIONS_FILE,
    ],
    ["a package imported from the table", "react", EDITION_WEB_NAV_FUNCTIONS_FILE],
  ])("resolves nothing else: %s", (_name, source, importer) => {
    expect(resolved(plugin, source, importer)).toBeNull();
  });
});

describe("a Vite build through the plugin carries the items and the `visible` file", () => {
  /** What Vite bundles from `entry`, with or without the plugin, as one string of code. */
  async function bundled(entry: string, withPlugin: boolean): Promise<string> {
    const output = (await build({
      configFile: false,
      root: fileURLToPath(new URL(".", import.meta.url)),
      logLevel: "silent",
      plugins: withPlugin ? [editionWebNavPlugin(ITEMS)] : [],
      build: { write: false, minify: false, ssr: entry },
    })) as Rollup.RollupOutput;
    return output.output.map((chunk) => ("code" in chunk ? chunk.code : "")).join("\n");
  }

  // What the `visible` fixture alone spells.
  const VISIBLE_MARK = "isAdmin";

  it("the item table carries the items as data and no `visible`", async () => {
    const code = await bundled(EDITION_WEB_NAV_TABLE_FILE, true);
    expect(code).toContain('"/test-ee/nav"');
    expect(code).toContain('"org-nav-test-ee-second"');
    expect(code).not.toContain(VISIBLE_MARK);
  });

  it("the function table carries the `visible` function under the route's id", async () => {
    const code = await bundled(EDITION_WEB_NAV_FUNCTIONS_FILE, true);
    expect(code).toContain(VISIBLE_MARK);
    expect(code).toContain('"test-ee-nav"');
    expect(code).not.toContain("test-ee-second");
  });

  it("without the plugin neither table carries either", async () => {
    for (const entry of [EDITION_WEB_NAV_TABLE_FILE, EDITION_WEB_NAV_FUNCTIONS_FILE]) {
      const code = await bundled(entry, false);
      expect(code).not.toContain("test-ee");
      expect(code).not.toContain(VISIBLE_MARK);
      // Not vacuous: the empty table itself was bundled.
      expect(code).toContain("editionWebNav");
    }
  });
});
