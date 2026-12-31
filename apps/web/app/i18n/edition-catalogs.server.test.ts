import { afterEach, describe, expect, it, vi } from "vitest";
import {
  entranceCatalogFake,
  restCatalogFake,
  writtenEditionCatalogs,
} from "../testing/edition-catalogs-written";
import { I18N_NAMESPACES, SUPPORTED_LOCALES } from "./config";
import {
  editionCatalogs,
  joinEditionCatalogs,
  parseEditionCatalogs,
} from "./edition-catalogs.server";
import { ENTRANCE_NAMESPACES, REST_NAMESPACES } from "./entrance";
import { RESOURCES as CORE } from "./resources.server";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** Evaluate the server's catalog afresh, as a build that wrote `entries` would. */
async function serverCatalog(entries: readonly unknown[] | undefined) {
  vi.resetModules();
  vi.stubEnv(
    "MW_EDITION_WEB_CATALOGS",
    entries === undefined ? undefined : writtenEditionCatalogs(entries),
  );
  return await import("./resources.server");
}

/** The namespaces one language holds, sorted: the catalog's own order is not the list's. */
const namespacesOf = (resources: Record<string, object>, locale: string): string[] =>
  Object.keys(resources[locale] ?? {}).sort();

const sorted = (...namespaces: readonly string[]): string[] => [...namespaces].sort();

describe("what a build wrote about its EE web module's catalogs", () => {
  it.each([
    ["nothing written", undefined],
    ["an empty value", ""],
  ])("reads %s as no namespaces", (_name, value) => {
    expect(parseEditionCatalogs(value)).toEqual([]);
  });

  it("reads back what the build wrote", () => {
    const entries = [restCatalogFake(), entranceCatalogFake()];
    expect(parseEditionCatalogs(writtenEditionCatalogs(entries))).toStrictEqual(entries);
    expect(parseEditionCatalogs(writtenEditionCatalogs([]))).toStrictEqual([]);
  });

  it.each([
    ["not JSON", "[{namespace", /are not JSON/],
    ["JSON null", "null", /are not a list/],
    ["an object", '{"catalogs":[]}', /are not a list/],
    ["a string", '"testEeCatalog"', /are not a list/],
  ])("throws on a written value that is %s", (_name, value, message) => {
    expect(() => parseEditionCatalogs(value)).toThrow(message);
  });

  it("reads the running build's own value", () => {
    vi.stubEnv("MW_EDITION_WEB_CATALOGS", undefined);
    expect(editionCatalogs()).toEqual([]);
    vi.stubEnv("MW_EDITION_WEB_CATALOGS", writtenEditionCatalogs([restCatalogFake()]));
    expect(editionCatalogs()).toStrictEqual([restCatalogFake()]);
  });
});

describe("joining the written namespaces to the real core catalog", () => {
  it("the catalog under test is the real one, with nothing written", () => {
    // This file imports the catalog without a written value: it is the core's.
    for (const locale of SUPPORTED_LOCALES) {
      expect(namespacesOf(CORE, locale)).toEqual(sorted(...I18N_NAMESPACES));
    }
    expect(I18N_NAMESPACES).toHaveLength(38);
  });

  it("nothing written: the core catalog itself, and no namespace in either tier", () => {
    const joined = joinEditionCatalogs(CORE, []);
    expect(joined.resources).toBe(CORE);
    expect(joined).toStrictEqual({ resources: CORE, entranceNamespaces: [], restNamespaces: [] });
  });

  it("one namespace for the rest: in every language, beside the core's, and the core is not written to", () => {
    const before = JSON.stringify(CORE);
    const joined = joinEditionCatalogs(CORE, [restCatalogFake()]);
    expect(joined.resources).not.toBe(CORE);
    for (const locale of SUPPORTED_LOCALES) {
      expect(namespacesOf(joined.resources, locale)).toEqual(
        sorted(...I18N_NAMESPACES, "testEeCatalog"),
      );
      expect(joined.resources[locale].testEeCatalog).toStrictEqual({
        word: `test-ee word (${locale})`,
      });
      // Every core namespace is the core's own object, untouched.
      for (const namespace of I18N_NAMESPACES) {
        expect(joined.resources[locale][namespace]).toBe(CORE[locale][namespace]);
      }
    }
    expect(joined.entranceNamespaces).toEqual([]);
    expect(joined.restNamespaces).toEqual(["testEeCatalog"]);
    expect(JSON.stringify(CORE)).toBe(before);
  });

  it("a namespace declared for the entrance is in the entrance tier, and only there", () => {
    const joined = joinEditionCatalogs(CORE, [restCatalogFake(), entranceCatalogFake()]);
    expect(joined.entranceNamespaces).toEqual(["testEeEntrance"]);
    expect(joined.restNamespaces).toEqual(["testEeCatalog"]);
  });

  // One refusal arm serves every core name: the first and the last stand for the list.
  it.each(I18N_NAMESPACES.filter((_, index, all) => index === 0 || index === all.length - 1))(
    "a written namespace named %s does not join: the core holds it",
    (namespace) => {
      expect(() => joinEditionCatalogs(CORE, [{ ...restCatalogFake(), namespace }])).toThrow(
        `do not join this server's catalog: the en catalog already holds "${namespace}" (item 0)`,
      );
    },
  );

  it.each(SUPPORTED_LOCALES)("a written namespace without %s does not join", (missing) => {
    const { [missing]: _dropped, ...others } = restCatalogFake().locales;
    expect(() => joinEditionCatalogs(CORE, [{ ...restCatalogFake(), locales: others }])).toThrow(
      `do not join this server's catalog: "testEeCatalog" has no ${missing} catalog (item 0)`,
    );
  });

  it.each([
    ["text", "test-ee word"],
    ["a list", [{ word: "test-ee word" }]],
    ["null", null],
  ])("a written namespace whose content in one language is %s does not join", (_name, content) => {
    const locales = { ...restCatalogFake().locales, ja: content };
    expect(() => joinEditionCatalogs(CORE, [{ ...restCatalogFake(), locales }])).toThrow(
      '"testEeCatalog" has no ja catalog (item 0)',
    );
  });

  it("the same name written twice does not join: the second would replace the first", () => {
    expect(() => joinEditionCatalogs(CORE, [restCatalogFake(), restCatalogFake()])).toThrow(
      'the en catalog already holds "testEeCatalog" (item 1)',
    );
  });

  it.each(["constructor", "toString", "hasOwnProperty", "valueOf", "__proto__"])(
    "a written namespace named %s, which every object has, does not join",
    (namespace) => {
      expect(() => joinEditionCatalogs(CORE, [{ ...restCatalogFake(), namespace }])).toThrow(
        `the en catalog already holds "${namespace}" (item 0)`,
      );
    },
  );

  it.each([
    ["text", "testEeCatalog"],
    ["null", null],
    ["a list", [restCatalogFake()]],
    ["an entry without a name", { locales: restCatalogFake().locales }],
    ["an entry without languages", { namespace: "testEeCatalog" }],
  ])("a written item that is %s does not join", (_name, item) => {
    expect(() => joinEditionCatalogs(CORE, [restCatalogFake(), item])).toThrow(
      "item 1 is not a namespace entry",
    );
  });

  it("a refused join leaves the core catalog as it was", () => {
    const before = JSON.stringify(CORE);
    expect(() =>
      joinEditionCatalogs(CORE, [restCatalogFake(), { ...restCatalogFake(), namespace: "common" }]),
    ).toThrow("already holds");
    expect(JSON.stringify(CORE)).toBe(before);
    for (const locale of SUPPORTED_LOCALES) {
      expect(CORE[locale]).not.toHaveProperty("testEeCatalog");
    }
  });
});

describe("the server's catalog, evaluated as a build wrote it", () => {
  it("nothing written: every language holds exactly the core's namespaces", async () => {
    const { RESOURCES } = await serverCatalog(undefined);
    for (const locale of SUPPORTED_LOCALES) {
      expect(namespacesOf(RESOURCES, locale)).toEqual(sorted(...I18N_NAMESPACES));
    }
  });

  it("the empty list written: the same", async () => {
    const { RESOURCES } = await serverCatalog([]);
    for (const locale of SUPPORTED_LOCALES) {
      expect(namespacesOf(RESOURCES, locale)).toEqual(sorted(...I18N_NAMESPACES));
    }
  });

  it("one namespace for the rest: the rest carries it, the entrance does not, the whole does", async () => {
    const written = await serverCatalog([restCatalogFake()]);
    for (const locale of SUPPORTED_LOCALES) {
      const [entrance, rest, whole] = [
        written.entranceChainResources(locale),
        written.restChainResources(locale),
        written.clientChainResources(locale),
      ];
      for (const chainLocale of Object.keys(whole)) {
        expect(namespacesOf(entrance, chainLocale)).toEqual(sorted(...ENTRANCE_NAMESPACES));
        expect(namespacesOf(rest, chainLocale)).toEqual(
          sorted(...REST_NAMESPACES, "testEeCatalog"),
        );
        expect(namespacesOf(whole, chainLocale)).toEqual(
          sorted(...I18N_NAMESPACES, "testEeCatalog"),
        );
      }
    }
  });

  it("one namespace for the entrance: the entrance carries it, the rest does not, the whole does", async () => {
    const written = await serverCatalog([entranceCatalogFake()]);
    for (const locale of SUPPORTED_LOCALES) {
      const [entrance, rest, whole] = [
        written.entranceChainResources(locale),
        written.restChainResources(locale),
        written.clientChainResources(locale),
      ];
      for (const chainLocale of Object.keys(whole)) {
        expect(namespacesOf(entrance, chainLocale)).toEqual(
          sorted(...ENTRANCE_NAMESPACES, "testEeEntrance"),
        );
        expect(namespacesOf(rest, chainLocale)).toEqual(sorted(...REST_NAMESPACES));
        expect(namespacesOf(whole, chainLocale)).toEqual(
          sorted(...I18N_NAMESPACES, "testEeEntrance"),
        );
      }
    }
  });

  it("the rest's name changes with a namespace for the rest, and not with one for the entrance", async () => {
    const plain = await serverCatalog(undefined);
    const names = Object.fromEntries(
      SUPPORTED_LOCALES.map((locale) => [locale, plain.restCatalogVersion(locale)]),
    );
    const withRest = await serverCatalog([restCatalogFake()]);
    const withEntrance = await serverCatalog([entranceCatalogFake()]);
    for (const locale of SUPPORTED_LOCALES) {
      expect(withRest.restCatalogVersion(locale)).toMatch(/^[0-9a-f]{16}$/);
      expect(withRest.restCatalogVersion(locale)).not.toBe(names[locale]);
      expect(withEntrance.restCatalogVersion(locale)).toBe(names[locale]);
    }
  });

  it("the server's own t reads a written namespace, in the language asked and through en", async () => {
    const { ja: _dropped, ...others } = restCatalogFake().locales;
    await serverCatalog([
      restCatalogFake(),
      { namespace: "testEeSparse", locales: { ...others, ja: {} } },
    ]);
    const { getFixedTForLocale } = await import("./i18next.server");
    expect(getFixedTForLocale("ja")("testEeCatalog:word")).toBe("test-ee word (ja)");
    expect(getFixedTForLocale("zh-Hant")("testEeCatalog:word")).toBe("test-ee word (zh-Hant)");
    expect(getFixedTForLocale("ja")("testEeSparse:word")).toBe("test-ee word (en)");
    // The core's own copy is read as before.
    expect(getFixedTForLocale("ja")("auth:signin.title")).toBe("ログイン");
  });

  it("without a written value the server's t has no such namespace", async () => {
    await serverCatalog(undefined);
    const { getFixedTForLocale } = await import("./i18next.server");
    expect(getFixedTForLocale("ja")("testEeCatalog:word")).toBe("word");
  });

  it.each([
    ["a namespace the core holds", [{ ...restCatalogFake(), namespace: "common" }]],
    [
      "a namespace that lacks a language",
      [{ namespace: "testEeCatalog", locales: { en: {}, ja: {}, "zh-Hans": {} } }],
    ],
  ])("%s written into the build: the catalog does not evaluate", async (_name, entries) => {
    await expect(serverCatalog(entries)).rejects.toThrow("do not join this server's catalog");
  });

  it("a written value that is not a list: the catalog does not evaluate", async () => {
    vi.resetModules();
    vi.stubEnv("MW_EDITION_WEB_CATALOGS", '{"catalogs":[]}');
    await expect(import("./resources.server")).rejects.toThrow("are not a list");
  });
});
