import { oneWebCatalog } from "@matchwire/edition/testing";
import { describe, expect, it, vi } from "vitest";
import { I18N_NAMESPACES, SUPPORTED_LOCALES } from "./app/i18n/config";
import {
  EDITION_WEB_CATALOGS_KEY,
  EDITION_WEB_NAMESPACE_FORM,
  editionWebCatalogsDefine,
  readEditionWebCatalogs,
} from "./edition-web-catalogs";

const MODULE = "test-ee-web-module";

/** The two lists the app holds a bundle against: its own namespaces and its languages. */
const RULES = { coreNamespaces: I18N_NAMESPACES, locales: SUPPORTED_LOCALES };

/** An import seam that answers with `catalogs` and remembers what it was asked for. */
function moduleWith(catalogs: unknown) {
  return vi.fn(async (_specifier: string) => ({ catalogs }));
}

function read(catalogs: unknown) {
  return readEditionWebCatalogs(
    { MW_EE_WEB_MODULE: MODULE },
    { ...RULES, importModule: moduleWith(catalogs) },
  );
}

const fake = () => oneWebCatalog(SUPPORTED_LOCALES);

describe("readEditionWebCatalogs", () => {
  it.each([
    ["unset", {}],
    ["empty", { MW_EE_WEB_MODULE: "" }],
  ])("%s: answers no namespaces and imports nothing", async (_name, env) => {
    const importModule = moduleWith([fake()]);
    expect(await readEditionWebCatalogs(env, { ...RULES, importModule })).toEqual([]);
    expect(importModule).not.toHaveBeenCalled();
  });

  it("imports the variable's value verbatim and answers the module's one namespace", async () => {
    const importModule = moduleWith([fake()]);
    const specifier = "file:///somewhere/else/../test-ee-web.mjs?x=1";
    const catalogs = await readEditionWebCatalogs(
      { MW_EE_WEB_MODULE: specifier },
      { ...RULES, importModule },
    );
    expect(importModule.mock.calls).toEqual([[specifier]]);
    expect(catalogs).toStrictEqual([fake()]);
  });

  it("a module that cannot be imported: names the variable and the specifier, keeps the cause", async () => {
    const cause = new Error("Cannot find module");
    const attempt = readEditionWebCatalogs(
      { MW_EE_WEB_MODULE: "test-ee-not-there" },
      { ...RULES, importModule: () => Promise.reject(cause) },
    );
    await expect(attempt).rejects.toThrow(
      'MW_EE_WEB_MODULE is set but its module could not be imported (specifier: "test-ee-not-there")',
    );
    await expect(attempt).rejects.toHaveProperty("cause", cause);
  });

  it("a module that adds no namespace says so with an empty array", async () => {
    expect(await read([])).toEqual([]);
  });

  it.each([
    ["no export at all", undefined],
    ["an object", { testEeCatalog: {} }],
    ["a string", "testEeCatalog"],
    ["null", null],
  ])("`catalogs` is %s: refused, never read as no namespaces", async (_name, catalogs) => {
    await expect(read(catalogs)).rejects.toThrow(
      "MW_EE_WEB_MODULE names a module whose `catalogs` is not an array",
    );
  });

  it("a module without the export is refused the same way", async () => {
    await expect(
      readEditionWebCatalogs(
        { MW_EE_WEB_MODULE: MODULE },
        { ...RULES, importModule: async () => ({ routes: [], catalog: [fake()] }) },
      ),
    ).rejects.toThrow("`catalogs` is not an array");
  });

  it.each([
    ["null", null],
    ["a string", "testEeCatalog"],
    ["a number", 1],
    ["an array", [fake()]],
  ])("an entry that is %s: refused at its place", async (_name, entry) => {
    await expect(read([fake(), entry])).rejects.toThrow("a malformed entry (item 1)");
  });

  it("a hole in the array is refused at its place", async () => {
    // biome-ignore lint/suspicious/noSparseArray: the hole is the case.
    await expect(read([fake(), , fake()])).rejects.toThrow("a malformed entry (item 1)");
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["a number", 1],
    ["with the namespace separator", "a:b"],
    ["with the key separator", "a.b"],
    ["with a path separator", "a/b"],
    ["with a space", "a b"],
    ["starting with a digit", "1a"],
    ["with a hyphen", "a-b"],
    ["the prototype's key", "__proto__"],
  ])("a namespace %s: refused at its place", async (_name, namespace) => {
    const { namespace: _dropped, ...rest } = fake();
    const entry = namespace === undefined ? rest : { ...rest, namespace };
    await expect(read([entry])).rejects.toThrow("a malformed `namespace` (item 0");
  });

  it.each(["a", "testEeCatalog", "a1", "A"])("the namespace %s passes", async (namespace) => {
    expect(EDITION_WEB_NAMESPACE_FORM.test(namespace)).toBe(true);
    expect(await read([{ ...fake(), namespace }])).toStrictEqual([{ ...fake(), namespace }]);
  });

  it("an entry declared for the entrance keeps its declaration", async () => {
    const atEntrance = { ...fake(), tier: "entrance" };
    expect(await read([atEntrance])).toStrictEqual([atEntrance]);
  });

  it("an entry without a declaration has none", async () => {
    expect((await read([fake()]))[0]).not.toHaveProperty("tier");
    expect((await read([{ ...fake(), tier: undefined }]))[0]).not.toHaveProperty("tier");
  });

  it.each([["full"], ["rest"], ["Entrance"], [true], [null], [1]])(
    "the tier %j is refused, not read as the rest",
    async (tier) => {
      await expect(read([{ ...fake(), tier }])).rejects.toThrow(
        'a malformed `tier` (item 0, "testEeCatalog")',
      );
    },
  );

  it.each([
    ["missing", undefined],
    ["null", null],
    ["a string", "en"],
    ["an array", SUPPORTED_LOCALES.map(() => ({ word: "test-ee word" }))],
  ])("`locales` %s: refused at its place", async (_name, locales) => {
    await expect(read([{ namespace: "testEeCatalog", locales }])).rejects.toThrow(
      'an entry without `locales` (item 0, "testEeCatalog")',
    );
  });

  it("a refused bundle returns none of its entries, the well-formed ones included", async () => {
    await expect(read([fake(), { ...fake(), namespace: "a:b" }])).rejects.toThrow(
      "The bundle is refused whole",
    );
  });

  it("answers the fields of an entry and nothing else", async () => {
    const [entry] = await read([{ ...fake(), extra: "test-ee extra" }]);
    expect(Object.keys(entry ?? {})).toEqual(["namespace", "locales"]);
  });
});

describe("a namespace has one owner", () => {
  it("the core list is the real one", () => {
    // The cases below run once per core namespace; with an empty list they would pass over nothing.
    expect(I18N_NAMESPACES.length).toBeGreaterThan(0);
    expect(I18N_NAMESPACES).toContain("common");
  });

  it.each(I18N_NAMESPACES)(
    "the core namespace %s is not the bundle's to take",
    async (namespace) => {
      await expect(read([{ ...fake(), namespace }])).rejects.toThrow(
        `a namespace the core catalog already has (item 0, "${namespace}")`,
      );
    },
  );

  it("a core name is refused whatever the entry holds, an empty catalog included", async () => {
    const empty = Object.fromEntries(SUPPORTED_LOCALES.map((locale) => [locale, {}]));
    await expect(read([{ namespace: "common", locales: empty }])).rejects.toThrow(
      'a namespace the core catalog already has (item 0, "common")',
    );
  });

  it("a name in another case is another name", async () => {
    expect((await read([{ ...fake(), namespace: "Common" }]))[0]?.namespace).toBe("Common");
  });

  it("the same name twice is refused at the second place", async () => {
    await expect(read([fake(), { ...fake(), tier: "entrance" }])).rejects.toThrow(
      'a namespace whose name is already taken (item 1, "testEeCatalog")',
    );
  });

  it.each([
    "constructor",
    "toString",
    "hasOwnProperty",
    "valueOf",
    "isPrototypeOf",
    "toLocaleString",
    "propertyIsEnumerable",
  ])("the name %s, which every object has, is no namespace's", async (namespace) => {
    await expect(read([{ ...fake(), namespace }])).rejects.toThrow(
      `a namespace whose name is already taken (item 0, "${namespace}")`,
    );
  });

  it("the rule is the list it is given", async () => {
    const attempt = readEditionWebCatalogs(
      { MW_EE_WEB_MODULE: MODULE },
      { ...RULES, coreNamespaces: ["testEeCatalog"], importModule: moduleWith([fake()]) },
    );
    await expect(attempt).rejects.toThrow('the core catalog already has (item 0, "testEeCatalog")');
  });
});

describe("a namespace holds every language the app speaks", () => {
  it("the language list is the real one", () => {
    expect(SUPPORTED_LOCALES.length).toBeGreaterThan(1);
  });

  it.each(SUPPORTED_LOCALES)("without %s: refused, naming the language", async (missing) => {
    const { [missing]: _dropped, ...others } = fake().locales;
    await expect(read([{ ...fake(), locales: others }])).rejects.toThrow(
      `a namespace that lacks a language (item 0, "testEeCatalog": ${missing})`,
    );
  });

  it("a language whose content JSON drops counts as missing", async () => {
    await expect(
      read([{ ...fake(), locales: { ...fake().locales, ja: undefined } }]),
    ).rejects.toThrow('lacks a language (item 0, "testEeCatalog": ja)');
  });

  it.each(["fr", "EN", "zh", "constructor", "__proto__"])(
    "with %s beside the app's languages: refused, naming the language",
    async (extra) => {
      const locales = JSON.parse(
        JSON.stringify(fake().locales).replace(/^\{/, `{${JSON.stringify(extra)}:{},`),
      ) as Record<string, object>;
      await expect(read([{ ...fake(), locales }])).rejects.toThrow(
        `a language the app does not speak (item 0, "testEeCatalog": ${extra})`,
      );
    },
  );

  it.each([
    ["null", null],
    ["a string", "test-ee word"],
    ["an array", [{ word: "test-ee word" }]],
    ["a number", 1],
  ])("a language whose content is %s: refused, naming the language", async (_name, content) => {
    await expect(
      read([{ ...fake(), locales: { ...fake().locales, "zh-Hans": content } }]),
    ).rejects.toThrow('not a catalog (item 0, "testEeCatalog": zh-Hans)');
  });

  it("a language with no keys passes", async () => {
    const locales = { ...fake().locales, ja: {} };
    expect(await read([{ ...fake(), locales }])).toStrictEqual([{ ...fake(), locales }]);
  });

  it("a refused bundle returns none of its entries, the well-formed ones included", async () => {
    const { ja: _dropped, ...withoutJa } = fake().locales;
    await expect(read([fake(), { namespace: "testEeOther", locales: withoutJa }])).rejects.toThrow(
      "The bundle is refused whole",
    );
    await expect(read([fake(), { ...fake(), namespace: "common" }])).rejects.toThrow(
      "The bundle is refused whole",
    );
  });

  it("two namespaces, one of them for the entrance, both pass in the bundle's order", async () => {
    const bundle = [{ ...fake(), namespace: "testEeEntrance", tier: "entrance" }, fake()];
    expect(await read(bundle)).toStrictEqual(bundle);
  });
});

describe("readEditionWebCatalogs answers a copy, written once", () => {
  it("an entry that answers differently on each read is returned as its first answer", async () => {
    let reads = 0;
    const shifting = {
      namespace: "testEeCatalog",
      locales: Object.fromEntries(
        SUPPORTED_LOCALES.map((locale) => [
          locale,
          {
            get word() {
              reads += 1;
              return `test-ee read ${reads} (${locale})`;
            },
          },
        ]),
      ),
    };
    const [entry] = await read([shifting]);
    // One read per language, and what is returned is what those reads answered.
    expect(reads).toBe(SUPPORTED_LOCALES.length);
    expect(entry?.locales).toStrictEqual(
      Object.fromEntries(
        SUPPORTED_LOCALES.map((locale, index) => [
          locale,
          { word: `test-ee read ${index + 1} (${locale})` },
        ]),
      ),
    );
  });

  it("a namespace that changes after the first read is checked as it was read", async () => {
    let reads = 0;
    const shifting = {
      ...fake(),
      get namespace() {
        reads += 1;
        return reads === 1 ? "testEeCatalog" : "a:b";
      },
    };
    expect((await read([shifting]))[0]?.namespace).toBe("testEeCatalog");
    expect(reads).toBe(1);
  });

  it("writing to what was returned leaves the module's own entry as it was", async () => {
    const own = fake();
    const [entry] = await read([own]);
    expect(entry).not.toBe(own);
    expect(entry?.locales).not.toBe(own.locales);
    (entry?.locales.en as { word: string }).word = "test-ee overwritten";
    expect(own).toStrictEqual(fake());
  });

  it("a value JSON does not hold is not in the copy", async () => {
    const [entry] = await read([
      { ...fake(), locales: { ...fake().locales, en: { word: "test-ee word", say: () => "x" } } },
    ]);
    expect(entry?.locales.en).toStrictEqual({ word: "test-ee word" });
  });

  it("a bundle that cannot be written as JSON is refused, with the cause", async () => {
    const circular: Record<string, unknown> = { word: "test-ee word" };
    circular.self = circular;
    const attempt = read([{ ...fake(), locales: { ...fake().locales, en: circular } }]);
    await expect(attempt).rejects.toThrow("cannot be written as JSON");
    await expect(attempt).rejects.toHaveProperty("cause", expect.any(TypeError));
  });

  it("an array that writes itself as something else is refused", async () => {
    const disguised = Object.assign([fake()], { toJSON: () => ({ namespace: "testEeCatalog" }) });
    await expect(read(disguised)).rejects.toThrow("is not an array once written as JSON");
    const silent = Object.assign([fake()], { toJSON: () => undefined });
    await expect(read(silent)).rejects.toThrow("is not an array once written as JSON");
  });
});

describe("editionWebCatalogsDefine", () => {
  it.each([
    ["unset", {}],
    ["empty", { MW_EE_WEB_MODULE: "" }],
  ])("%s: writes nothing, whatever it is handed", (_name, env) => {
    expect(editionWebCatalogsDefine(env, [fake()])).toStrictEqual({});
  });

  it("set: writes the entries under the one key, as a string literal holding their JSON", () => {
    const entries = [fake(), { ...fake(), namespace: "testEeEntrance", tier: "entrance" as const }];
    const define = editionWebCatalogsDefine({ MW_EE_WEB_MODULE: MODULE }, entries);
    expect(EDITION_WEB_CATALOGS_KEY).toBe("import.meta.env.MW_EDITION_WEB_CATALOGS");
    expect(Object.keys(define)).toEqual([EDITION_WEB_CATALOGS_KEY]);
    const literal = define[EDITION_WEB_CATALOGS_KEY] as string;
    expect(JSON.parse(JSON.parse(literal) as string)).toStrictEqual(entries);
  });

  it("set, with a module that adds no namespace: writes the empty list", () => {
    const define = editionWebCatalogsDefine({ MW_EE_WEB_MODULE: MODULE }, []);
    expect(JSON.parse(JSON.parse(define[EDITION_WEB_CATALOGS_KEY] as string) as string)).toEqual(
      [],
    );
  });
});
