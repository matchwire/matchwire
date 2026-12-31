import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  oneWebFragment,
  oneWebText,
  testEeFragmentPoint,
  testEeLoadedFragmentPoint,
  testEeTextPoint,
} from "@matchwire/edition/testing";
import type { WebFragmentPointDeclaration } from "@matchwire/edition";
import ts from "typescript";
import { build, type Plugin, type Rollup } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  EDITION_WEB_FRAGMENT_FUNCTIONS_FILE,
  EDITION_WEB_FRAGMENT_TABLE_FILE,
  EDITION_WEB_FRAGMENTS_PLUGIN,
  editionWebFragmentFunctionsSource,
  editionWebFragmentsPlugin,
  editionWebFragmentTableSource,
  readEditionWebFragments,
} from "./edition-web-fragments";

/** A point no page declares, as the declaring function builds one: the three keys. */
function declareTestPoint(id: string): WebFragmentPointDeclaration {
  return { id, kind: "fragment", load: false };
}

const fixture = (name: string): string =>
  fileURLToPath(new URL(`./app/testing/${name}`, import.meta.url));

const COMPONENT_FILE = fixture("edition-web-fragment-fixture.tsx");
const LOAD_FILE = fixture("edition-web-fragment-load-fixture.server.ts");
const TEXT_FILE = fixture("edition-web-fragment-text-fixture.server.ts");
const MODULE = "test-ee-web-module";

/** The points the reads below are held against: the three for tests. */
const POINTS = [testEeFragmentPoint, testEeLoadedFragmentPoint, testEeTextPoint];

/** An import seam that answers with `fragments` and remembers what it was asked for. */
function moduleWith(fragments: unknown) {
  return vi.fn(async (_specifier: string) => ({ fragments }));
}

function read(fragments: unknown) {
  return readEditionWebFragments(
    { MW_EE_WEB_MODULE: MODULE },
    { points: POINTS, importModule: moduleWith(fragments) },
  );
}

const fake = () => oneWebFragment(testEeFragmentPoint, { component: COMPONENT_FILE });
const loadedFake = () =>
  oneWebFragment(testEeLoadedFragmentPoint, { component: COMPONENT_FILE, load: LOAD_FILE });
const textFake = () => oneWebText(testEeTextPoint, TEXT_FILE);

describe("readEditionWebFragments", () => {
  it.each([
    ["unset", {}],
    ["empty", { MW_EE_WEB_MODULE: "" }],
  ])("%s: answers no fragments and imports nothing", async (_name, env) => {
    const importModule = moduleWith([fake()]);
    expect(await readEditionWebFragments(env, { points: POINTS, importModule })).toEqual([]);
    expect(importModule).not.toHaveBeenCalled();
  });

  it("imports the variable's value verbatim and answers the module's one fragment", async () => {
    const entry = fake();
    const importModule = moduleWith([entry]);
    const specifier = "file:///somewhere/else/../test-ee-web.mjs?x=1";
    const fragments = await readEditionWebFragments(
      { MW_EE_WEB_MODULE: specifier },
      { points: POINTS, importModule },
    );
    expect(importModule.mock.calls).toEqual([[specifier]]);
    expect(fragments).toStrictEqual([{ point: "test-ee.fragment", component: COMPONENT_FILE }]);
    // A copy, so nothing the module does to its own object later reaches the build.
    expect(fragments[0]).not.toBe(entry);
    expect(Object.getPrototypeOf(fragments[0])).toBe(Object.prototype);
  });

  it("keeps a `load` file and the order the module lists", async () => {
    expect(await read([loadedFake(), fake()])).toStrictEqual([
      { point: "test-ee.loaded-fragment", component: COMPONENT_FILE, load: LOAD_FILE },
      { point: "test-ee.fragment", component: COMPONENT_FILE },
    ]);
  });

  it("a module that cannot be imported: names the variable and the specifier, keeps the cause", async () => {
    const cause = new Error("Cannot find module");
    const attempt = readEditionWebFragments(
      { MW_EE_WEB_MODULE: "test-ee-not-there" },
      { points: POINTS, importModule: () => Promise.reject(cause) },
    );
    await expect(attempt).rejects.toThrow(
      'MW_EE_WEB_MODULE is set but its module could not be imported (specifier: "test-ee-not-there")',
    );
    await expect(attempt).rejects.toHaveProperty("cause", cause);
  });

  it.each([
    ["no export", undefined],
    ["an object", { 0: fake(), length: 1 }],
    ["a string", "test-ee.fragment"],
  ])("refuses `fragments` that is not an array: %s", async (_name, fragments) => {
    await expect(read(fragments)).rejects.toThrow(/MW_EE_WEB_MODULE .*`fragments` is not an array/);
  });

  it("answers no fragments for a module that lists none", async () => {
    expect(await read([])).toEqual([]);
  });

  it("refuses a module that has no exports object at all", async () => {
    const attempt = readEditionWebFragments(
      { MW_EE_WEB_MODULE: MODULE },
      { points: POINTS, importModule: async () => null },
    );
    await expect(attempt).rejects.toThrow("`fragments` is not an array");
  });
});

describe("a malformed entry refuses the bundle, naming where", () => {
  it.each([
    ["null", null],
    ["a string", "test-ee.fragment"],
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

  const DIRECTORY = dirname(COMPONENT_FILE);
  it.each([
    ["point missing", { component: COMPONENT_FILE }, "point"],
    ["point empty", { ...fake(), point: "" }, "point"],
    ["point a number", { ...fake(), point: 7 }, "point"],
    ["point an object", { ...fake(), point: testEeFragmentPoint }, "point"],
    ["component relative", { ...fake(), component: "app/testing/x.tsx" }, "component"],
    [
      "component not there",
      { ...fake(), component: `${COMPONENT_FILE}.is-not-there` },
      "component",
    ],
    ["component a directory", { ...fake(), component: DIRECTORY }, "component"],
    ["component a number", { ...fake(), component: 7 }, "component"],
    ["component null", { ...fake(), component: null }, "component"],
    [
      "component a URL object",
      { ...fake(), component: new URL(`file://${COMPONENT_FILE}`) },
      "component",
    ],
    ["load relative", { ...loadedFake(), load: "./load.server.ts" }, "load"],
    ["load not there", { ...loadedFake(), load: `${LOAD_FILE}.is-not-there` }, "load"],
    ["load a directory", { ...loadedFake(), load: DIRECTORY }, "load"],
    ["load a function", { ...loadedFake(), load: () => null }, "load"],
    ["load empty", { ...loadedFake(), load: "" }, "load"],
    ["text relative", { ...textFake(), text: "./text.server.ts" }, "text"],
    ["text not there", { ...textFake(), text: `${TEXT_FILE}.is-not-there` }, "text"],
    ["text a directory", { ...textFake(), text: DIRECTORY }, "text"],
    ["text a function", { ...textFake(), text: () => null }, "text"],
    ["a misspelt field", { point: "test-ee.fragment", compnent: COMPONENT_FILE }, "compnent"],
    ["a field no fragment has", { ...fake(), shell: "staff" }, "shell"],
  ])("an entry with %s", async (_name, entry, field) => {
    const refusal = read([fake(), entry]);
    await expect(refusal).rejects.toThrow("MW_EE_WEB_MODULE");
    await expect(refusal).rejects.toThrow("item 1");
    await expect(refusal).rejects.toThrow(`\`${field}\``);
  });

  const circular: Record<string, unknown> = {};
  circular.self = circular;
  it.each([
    ["a BigInt", 10n, "a value of type bigint"],
    ["an object that holds itself", circular, "a value of type object"],
    ["a symbol", Symbol("test-ee"), "a value of type symbol"],
    ["null", null, "null"],
  ])(
    "names the variable, the position and the field for a value JSON cannot write: %s",
    async (_name, value, named) => {
      const refusal = read([fake(), { ...fake(), component: value }]);
      await expect(refusal).rejects.toThrow("MW_EE_WEB_MODULE");
      await expect(refusal).rejects.toThrow('item 1, "test-ee.fragment"');
      await expect(refusal).rejects.toThrow("`component`");
      await expect(refusal).rejects.toThrow(named);
    },
  );

  it("returns none of a refused bundle, the well-formed entries included", async () => {
    let returned: unknown = "nothing was returned";
    try {
      returned = await read([fake(), { ...fake(), component: "relative.tsx" }]);
    } catch {
      // The refusal itself is pinned above; here only what came back matters.
    }
    expect(returned).toBe("nothing was returned");
  });
});

describe("an entry is read once", () => {
  it("reads each field a single time, and returns the values it checked", async () => {
    const reads: Record<string, number> = {};
    const entry = new Proxy(loadedFake(), {
      get(target, field, receiver) {
        if (typeof field === "string") reads[field] = (reads[field] ?? 0) + 1;
        return Reflect.get(target, field, receiver);
      },
    });
    expect(await read([entry])).toStrictEqual([loadedFake()]);
    expect(reads).toStrictEqual({ point: 1, component: 1, load: 1, text: 1 });
  });

  it("an entry that answers differently on a second read is returned as it was checked", async () => {
    let componentReads = 0;
    const entry = {
      point: "test-ee.fragment",
      get component() {
        componentReads += 1;
        return componentReads === 1 ? COMPONENT_FILE : "relative-on-the-second-read.tsx";
      },
    };
    expect(await read([entry])).toStrictEqual([fake()]);
    expect(componentReads).toBe(1);
  });
});

describe("a point has one owner", () => {
  const readAgainst = (points: readonly WebFragmentPointDeclaration[], fragments: unknown) =>
    readEditionWebFragments(
      { MW_EE_WEB_MODULE: MODULE },
      { points, importModule: moduleWith(fragments) },
    );

  it("refuses a fragment for a point the app does not declare, naming it and the declared ones", async () => {
    const refusal = read([fake(), { ...fake(), point: "test-ee.undeclared" }]);
    await expect(refusal).rejects.toThrow("MW_EE_WEB_MODULE");
    await expect(refusal).rejects.toThrow(
      'a point the app does not declare (item 1, "test-ee.undeclared")',
    );
    await expect(refusal).rejects.toThrow(
      "test-ee.fragment, test-ee.loaded-fragment, test-ee.text",
    );
  });

  it("refuses every fragment when the app declares no point", async () => {
    await expect(readAgainst([], [fake()])).rejects.toThrow(
      'a point the app does not declare (item 0, "test-ee.fragment")',
    );
    await expect(readAgainst([], [fake()])).rejects.toThrow("it declares none");
    // The empty bundle is the one such an app takes.
    expect(await readAgainst([], [])).toEqual([]);
  });

  it("refuses a name every object has, which no declaration carries", async () => {
    await expect(read([{ ...fake(), point: "constructor" }])).rejects.toThrow(
      'a point the app does not declare (item 0, "constructor")',
    );
  });

  it("refuses two fragments for one point", async () => {
    await expect(read([fake(), loadedFake(), fake()])).rejects.toThrow(
      'two fragments for one point (item 2, "test-ee.fragment")',
    );
  });

  it("takes one component file at two points", async () => {
    const second = declareTestPoint("test-ee.second-place");
    const fragments = [fake(), oneWebFragment(second, { component: COMPONENT_FILE })];
    expect(await readAgainst([testEeFragmentPoint, second], fragments)).toStrictEqual([
      { point: "test-ee.fragment", component: COMPONENT_FILE },
      { point: "test-ee.second-place", component: COMPONENT_FILE },
    ]);
  });
});

describe("an entry agrees with its point about loading", () => {
  it("refuses a fragment without `load` at a point that loads", async () => {
    const { load: _load, ...withoutLoad } = loadedFake();
    await expect(read([withoutLoad])).rejects.toThrow(
      'a fragment without `load` for a point that loads (item 0, "test-ee.loaded-fragment")',
    );
  });

  it("refuses a fragment with `load` at a point that does not load", async () => {
    await expect(read([{ ...fake(), load: LOAD_FILE }])).rejects.toThrow(
      'a fragment with `load` for a point that does not load (item 0, "test-ee.fragment")',
    );
  });

  it("refuses a fragment without `component`, at either point that renders", async () => {
    const { component: _plain, ...plainWithout } = fake();
    const { component: _loaded, ...loadedWithout } = loadedFake();
    await expect(read([plainWithout])).rejects.toThrow("a fragment without `component` (item 0");
    await expect(read([loadedWithout])).rejects.toThrow("a fragment without `component` (item 0");
  });
});

describe("an entry carries the files of its point's kind", () => {
  it("answers a text point's entry: `point` and `text`, and nothing else", async () => {
    const entry = textFake();
    const fragments = await read([fake(), entry]);
    expect(fragments[1]).toStrictEqual({ point: "test-ee.text", text: TEXT_FILE });
    expect(fragments[1]).not.toBe(entry);
  });

  it("refuses a text point's entry without `text`", async () => {
    await expect(read([{ point: "test-ee.text" }])).rejects.toThrow(
      'a fragment without `text` for a text point (item 0, "test-ee.text")',
    );
  });

  it.each([
    ["component", { ...textFake(), component: COMPONENT_FILE }],
    ["load", { ...textFake(), load: LOAD_FILE }],
    ["component", { ...textFake(), component: COMPONENT_FILE, load: LOAD_FILE }],
  ])("refuses a text point's entry that carries `%s`", async (field, entry) => {
    await expect(read([entry])).rejects.toThrow(
      `a fragment with \`${field}\` for a text point (item 0, "test-ee.text")`,
    );
  });

  it.each([
    ["a point that does not load", fake()],
    ["a point that loads", loadedFake()],
  ])("refuses `text` at %s", async (_name, entry) => {
    await expect(read([{ ...entry, text: TEXT_FILE }])).rejects.toThrow(
      "a fragment with `text` for a point that renders (item 0",
    );
  });

  it("reads `text` once, like every field", async () => {
    const reads: Record<string, number> = {};
    const entry = new Proxy(textFake(), {
      get(target, field, receiver) {
        if (typeof field === "string") reads[field] = (reads[field] ?? 0) + 1;
        return Reflect.get(target, field, receiver);
      },
    });
    expect(await read([entry])).toStrictEqual([textFake()]);
    expect(reads).toStrictEqual({ point: 1, component: 1, load: 1, text: 1 });
  });
});

describe("the app's own declarations are held to the rule before a bundle is read", () => {
  const readAgainst = (points: readonly WebFragmentPointDeclaration[]) => {
    const importModule = moduleWith([]);
    return {
      importModule,
      attempt: readEditionWebFragments({ MW_EE_WEB_MODULE: MODULE }, { points, importModule }),
    };
  };

  it("throws on an id declared twice, and says the mistake is the app's", async () => {
    const { attempt, importModule } = readAgainst([
      testEeFragmentPoint,
      declareTestPoint("test-ee.fragment"),
    ]);
    await expect(attempt).rejects.toThrow(
      'The web app declares the fragment point "test-ee.fragment" twice',
    );
    await expect(attempt).rejects.not.toThrow("The bundle is refused whole");
    // Before the bundle is read: the module was not imported.
    expect(importModule).not.toHaveBeenCalled();
  });

  it.each(["", "fragment", "Test.fragment", "test-ee.", "test-ee..fragment", "test ee.fragment"])(
    "throws on the malformed id %j",
    async (id) => {
      const { attempt, importModule } = readAgainst([testEeFragmentPoint, declareTestPoint(id)]);
      await expect(attempt).rejects.toThrow(
        "The web app declares a fragment point whose id is malformed",
      );
      await expect(attempt).rejects.toThrow(JSON.stringify(id));
      expect(importModule).not.toHaveBeenCalled();
    },
  );

  it("does not look at the declarations when the variable is unset", async () => {
    const importModule = moduleWith([]);
    const twice = [testEeFragmentPoint, testEeFragmentPoint];
    expect(await readEditionWebFragments({}, { points: twice, importModule })).toEqual([]);
  });
});

/**
 * The names a module's source exports, read with TypeScript's own parser. An
 * export in a form a table has no use for — a default, a re-export, a
 * function — is listed as its statement's text, so that it cannot go unseen.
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

/** What the plugin's `load` answers for a module id. */
function answerOf(fragments: Parameters<typeof editionWebFragmentsPlugin>[0], id: string): unknown {
  const { load } = editionWebFragmentsPlugin(fragments);
  if (typeof load !== "function") throw new Error("the plugin no longer has a load function");
  return Reflect.apply(load, undefined, [id]);
}

describe("editionWebFragmentsPlugin answers the app's two table files", () => {
  const fragments = [fake(), loadedFake(), textFake()];

  it("is named, and runs before the plugins that would read the files themselves", () => {
    const plugin = editionWebFragmentsPlugin(fragments);
    expect(plugin.name).toBe(EDITION_WEB_FRAGMENTS_PLUGIN);
    expect(plugin.enforce).toBe("pre");
  });

  it("answers the component table with every entry's component, under the file's own export names", () => {
    const answer = answerOf(fragments, EDITION_WEB_FRAGMENT_TABLE_FILE);
    expect(answer).toBe(editionWebFragmentTableSource(fragments));
    expect(exportedNames(answer as string)).toEqual(
      exportedNames(readFileSync(EDITION_WEB_FRAGMENT_TABLE_FILE, "utf8")),
    );
    // Not vacuous: the file exports something, and one name only.
    expect(exportedNames(answer as string)).toEqual(["editionWebFragmentComponents"]);
    expect(answer).toContain(`from ${JSON.stringify(COMPONENT_FILE)}`);
    expect(answer).toContain('"test-ee.fragment": file0');
    expect(answer).toContain('"test-ee.loaded-fragment": file0');
    expect(answer).not.toContain(LOAD_FILE);
    // A text point renders nothing: it has no row here, and its file is not imported.
    expect(answer).not.toContain("test-ee.text");
    expect(answer).not.toContain(TEXT_FILE);
  });

  it("answers the function table with each entry's `load` and each text point's function, under the file's own export names", () => {
    const answer = answerOf(fragments, EDITION_WEB_FRAGMENT_FUNCTIONS_FILE);
    expect(answer).toBe(editionWebFragmentFunctionsSource(fragments));
    expect(exportedNames(answer as string)).toEqual(
      exportedNames(readFileSync(EDITION_WEB_FRAGMENT_FUNCTIONS_FILE, "utf8")),
    );
    expect(exportedNames(answer as string)).toEqual([
      "editionWebFragmentLoads",
      "editionWebFragmentTexts",
    ]);
    expect(answer).toContain(`import file0 from ${JSON.stringify(LOAD_FILE)};`);
    expect(answer).toContain(`import file1 from ${JSON.stringify(TEXT_FILE)};`);
    expect(answer).toContain(
      'export const editionWebFragmentLoads = {\n  "test-ee.loaded-fragment": file0,\n};',
    );
    expect(answer).toContain(
      'export const editionWebFragmentTexts = {\n  "test-ee.text": file1,\n};',
    );
    expect(answer).not.toContain('"test-ee.fragment"');
    expect(answer).not.toContain(COMPONENT_FILE);
  });

  it("answers the same table however the file's id is suffixed", () => {
    expect(answerOf(fragments, `${EDITION_WEB_FRAGMENT_TABLE_FILE}?v=1`)).toBe(
      editionWebFragmentTableSource(fragments),
    );
  });

  it.each([
    ["the file the fragments are read by", fixture("../../edition-web-fragments.ts")],
    ["a component the table imports", COMPONENT_FILE],
    ["a file that only begins like the table", `${EDITION_WEB_FRAGMENT_TABLE_FILE}x`],
    ["the table's name in another directory", "/elsewhere/app/edition-web-fragment-table.ts"],
    ["a virtual module", "\0virtual:edition-web-fragment-table"],
  ])("answers nothing for any other file: %s", (_name, id) => {
    expect(answerOf(fragments, id)).toBeNull();
  });

  it("imports a file several points share once", () => {
    const source = editionWebFragmentTableSource(fragments);
    expect(source.match(/^import /gm)).toHaveLength(1);
  });

  it("an empty bundle's tables are the empty files' equals", () => {
    expect(editionWebFragmentTableSource([])).toBe(
      "export const editionWebFragmentComponents = {\n};\n",
    );
    expect(editionWebFragmentFunctionsSource([])).toBe(
      "export const editionWebFragmentLoads = {\n};\nexport const editionWebFragmentTexts = {\n};\n",
    );
  });
});

describe("a Vite build through the plugin carries the fragments' files", () => {
  /** What Vite bundles from `entry`, with or without the plugin, as one string of code. */
  async function bundled(entry: string, withPlugin: boolean): Promise<string> {
    const output = (await build({
      configFile: false,
      root: fileURLToPath(new URL(".", import.meta.url)),
      logLevel: "silent",
      plugins: withPlugin ? [editionWebFragmentsPlugin([fake(), loadedFake(), textFake()])] : [],
      build: {
        write: false,
        minify: false,
        // The server's shape: one entry, its packages left as imports.
        ssr: entry,
      },
    })) as Rollup.RollupOutput;
    return output.output.map((chunk) => ("code" in chunk ? chunk.code : "")).join("\n");
  }

  // What each fixture file alone spells: the component in its test id, the `load` in its
  // error, the text point's function in its sentence.
  const COMPONENT_MARK = "test-ee-fragment";
  const LOAD_MARK = "test-ee-load-fixture";
  const TEXT_MARK = "test-ee-text-fixture";

  it("the component table carries the component, and no `load`", async () => {
    const code = await bundled(EDITION_WEB_FRAGMENT_TABLE_FILE, true);
    expect(code).toContain(COMPONENT_MARK);
    expect(code).not.toContain(LOAD_MARK);
    expect(code).not.toContain(TEXT_MARK);
    expect(code).toContain('"test-ee.loaded-fragment"');
    expect(code).not.toContain("test-ee.text");
  });

  it("the function table carries the `load` and the text point's function", async () => {
    const code = await bundled(EDITION_WEB_FRAGMENT_FUNCTIONS_FILE, true);
    expect(code).toContain(LOAD_MARK);
    expect(code).toContain(TEXT_MARK);
    expect(code).toContain('"test-ee.text"');
    expect(code).not.toContain(COMPONENT_MARK);
    expect(code).toContain('"test-ee.loaded-fragment"');
  });

  it("without the plugin neither table carries either", async () => {
    for (const entry of [EDITION_WEB_FRAGMENT_TABLE_FILE, EDITION_WEB_FRAGMENT_FUNCTIONS_FILE]) {
      const code = await bundled(entry, false);
      expect(code).not.toContain(COMPONENT_MARK);
      expect(code).not.toContain(LOAD_MARK);
      expect(code).not.toContain(TEXT_MARK);
      expect(code).not.toContain("test-ee.");
      // Not vacuous: the empty table itself was bundled.
      expect(code).toContain("editionWebFragment");
    }
  });
});

describe("the plugin resolves a table's imports to the files the entries named", () => {
  /** What the plugin's `resolveId` answers for an import of `source` from `importer`. */
  function resolved(plugin: Plugin, source: string, importer: string | undefined): unknown {
    const { resolveId } = plugin;
    if (typeof resolveId !== "function") throw new Error("the plugin no longer resolves ids");
    return Reflect.apply(resolveId, undefined, [source, importer, {}]);
  }

  const plugin = editionWebFragmentsPlugin([fake(), loadedFake(), textFake()]);

  it("answers a bundle's file imported from either table with that file itself", () => {
    // By its real path, which for a file reached through no link is the path the entry named.
    const [component, load, text] = [COMPONENT_FILE, LOAD_FILE, TEXT_FILE].map((file) =>
      realpathSync.native(file),
    );
    expect(resolved(plugin, COMPONENT_FILE, EDITION_WEB_FRAGMENT_TABLE_FILE)).toBe(component);
    expect(resolved(plugin, LOAD_FILE, EDITION_WEB_FRAGMENT_FUNCTIONS_FILE)).toBe(load);
    expect(resolved(plugin, TEXT_FILE, EDITION_WEB_FRAGMENT_FUNCTIONS_FILE)).toBe(text);
    expect(resolved(plugin, COMPONENT_FILE, `${EDITION_WEB_FRAGMENT_TABLE_FILE}?v=1`)).toBe(
      component,
    );
  });

  it.each([
    ["a bundle's file imported from any other module", COMPONENT_FILE, fixture("../root.tsx")],
    ["a bundle's file with no importer", COMPONENT_FILE, undefined],
    ["another file imported from a table", fixture("../root.tsx"), EDITION_WEB_FRAGMENT_TABLE_FILE],
    ["a package imported from a table", "react", EDITION_WEB_FRAGMENT_TABLE_FILE],
  ])("resolves nothing else: %s", (_name, source, importer) => {
    expect(resolved(plugin, source, importer)).toBeNull();
  });

  // A build root that holds, under itself, a file at the entry's own absolute
  // path: where Vite looks first for a specifier that begins with "/". Beside
  // it, a link to the entry's directory, for an entry that names its file
  // through one.
  let parent: string;
  let root: string;
  let entryFile: string;
  let linkedEntryFile: string;
  beforeAll(() => {
    parent = realpathSync.native(mkdtempSync(join(tmpdir(), "mw-edition-web-fragments-")));
    root = join(parent, "root");
    entryFile = join(parent, "module", "fragment.ts");
    for (const [file, mark] of [
      [entryFile, "test-ee-entry-file"],
      [join(root, entryFile), "test-ee-shadow-file"],
    ] as const) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `export default ${JSON.stringify(mark)};\n`);
    }
    symlinkSync(join(parent, "module"), join(parent, "linked"), "dir");
    linkedEntryFile = join(parent, "linked", "fragment.ts");
  });
  afterAll(() => {
    rmSync(parent, { recursive: true, force: true });
  });

  async function bundledFrom(plugins: Plugin[]): Promise<string> {
    const output = (await build({
      configFile: false,
      root,
      logLevel: "silent",
      plugins,
      build: { write: false, minify: false, ssr: EDITION_WEB_FRAGMENT_TABLE_FILE },
    })) as Rollup.RollupOutput;
    return output.output.map((chunk) => ("code" in chunk ? chunk.code : "")).join("\n");
  }

  const shadowed = () =>
    editionWebFragmentsPlugin([oneWebFragment(testEeFragmentPoint, { component: entryFile })]);

  it("bundles the entry's file, not one at the same path under the build's root", async () => {
    const code = await bundledFrom([shadowed()]);
    expect(code).toContain("test-ee-entry-file");
    expect(code).not.toContain("test-ee-shadow-file");
  });

  it("answers an entry that names its file through a link with the file's real path", async () => {
    const linked = editionWebFragmentsPlugin([
      oneWebFragment(testEeFragmentPoint, { component: linkedEntryFile }),
    ]);
    // Not vacuous: the two spellings differ, and name one file.
    expect(linkedEntryFile).not.toBe(entryFile);
    expect(resolved(linked, linkedEntryFile, EDITION_WEB_FRAGMENT_TABLE_FILE)).toBe(entryFile);
    // The real path is not itself a specifier the table wrote.
    expect(resolved(linked, entryFile, EDITION_WEB_FRAGMENT_TABLE_FILE)).toBeNull();
    const code = await bundledFrom([linked]);
    expect(code).toContain("test-ee-entry-file");
    expect(code).not.toContain("test-ee-shadow-file");
  });

  it("the shadow is real: the same table without the plugin's resolution takes the file under the root", async () => {
    const { resolveId: _resolveId, ...withoutResolution } = shadowed();
    const code = await bundledFrom([withoutResolution]);
    expect(code).toContain("test-ee-shadow-file");
    expect(code).not.toContain("test-ee-entry-file");
  });
});
