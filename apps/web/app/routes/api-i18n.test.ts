import { afterEach, describe, expect, it, vi } from "vitest";
import { localeChain, SUPPORTED_LOCALES } from "../i18n/config";
import { REST_NAMESPACES } from "../i18n/entrance";
import { restCatalogVersion, restChainResources } from "../i18n/resources.server";
import {
  entranceCatalogFake,
  restCatalogFake,
  writtenEditionCatalogs,
} from "../testing/edition-catalogs-written";
import { loader } from "./api-i18n";

const load = (locale: string, version: string) =>
  loader({
    params: { locale, version },
    request: new Request(`https://app.test/api/i18n/${locale}/${version}`),
  } as unknown as Parameters<typeof loader>[0]);

describe("GET /api/i18n/:locale/:version", () => {
  it.each(SUPPORTED_LOCALES)(
    "%s: answers the rest of the chain, cacheable for good, with no cookie",
    async (locale) => {
      const response = await load(locale, restCatalogVersion(locale));
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      expect(response.headers.get("Content-Type")).toContain("application/json");
      expect(response.headers.getSetCookie()).toEqual([]);
      const body = await response.json();
      expect(body).toEqual(restChainResources(locale));
      expect(Object.keys(body).sort()).toEqual(locale === "en" ? ["en"] : ["en", locale].sort());
      for (const namespaces of Object.values(body)) {
        expect(Object.keys(namespaces as object).sort()).toEqual([...REST_NAMESPACES].sort());
      }
    },
  );

  it.each([
    ["fr", restCatalogVersion("en")],
    ["JA", restCatalogVersion("ja")],
    ["zh", restCatalogVersion("zh-Hans")],
    ["__proto__", restCatalogVersion("en")],
    ["ja", "0000000000000000"],
    ["ja", restCatalogVersion("en")],
    ["ja", ""],
    ["ja", `${restCatalogVersion("ja")}0`],
  ])(
    "%s / %s: a locale or a name this build does not answer is a 404 with no body",
    async (locale, version) => {
      const response = await load(locale, version);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
      expect(response.headers.get("Cache-Control")).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([]);
    },
  );
});

describe("GET /api/i18n/:locale/:version in a build made with an EE web module", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  /** The route and the catalog behind it, evaluated afresh as a build that wrote `entries` would. */
  async function built(entries: readonly unknown[]) {
    vi.resetModules();
    vi.stubEnv("MW_EDITION_WEB_CATALOGS", writtenEditionCatalogs(entries));
    const route = await import("./api-i18n");
    const catalog = await import("../i18n/resources.server");
    return {
      version: catalog.restCatalogVersion,
      load: (locale: string, version: string) =>
        route.loader({
          params: { locale, version },
          request: new Request(`https://app.test/api/i18n/${locale}/${version}`),
        } as unknown as Parameters<typeof route.loader>[0]),
    };
  }

  it.each(SUPPORTED_LOCALES)(
    "%s: a namespace written for the rest is answered for every language of the chain, beside the core's rest as it was",
    async (locale) => {
      const { load, version } = await built([restCatalogFake()]);
      const response = await load(locale, version(locale));
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable");
      const body = (await response.json()) as Record<string, Record<string, unknown>>;
      expect(Object.keys(body).sort()).toEqual([...localeChain(locale)].sort());
      for (const chainLocale of localeChain(locale)) {
        const { testEeCatalog, ...core } = body[chainLocale] ?? {};
        expect(testEeCatalog).toStrictEqual({ word: `test-ee word (${chainLocale})` });
        // What is left is the answer of a build without the namespace, value for value.
        expect(core).toEqual(restChainResources(locale)[chainLocale]);
      }
    },
  );

  it.each(SUPPORTED_LOCALES)(
    "%s: the name is another one, and the name of a build without the namespace is a 404",
    async (locale) => {
      const { load, version } = await built([restCatalogFake()]);
      expect(version(locale)).not.toBe(restCatalogVersion(locale));
      const response = await load(locale, restCatalogVersion(locale));
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
    },
  );

  it.each(SUPPORTED_LOCALES)(
    "%s: a namespace written for the entrance is not in the answer, and the name is unchanged",
    async (locale) => {
      const { load, version } = await built([entranceCatalogFake()]);
      expect(version(locale)).toBe(restCatalogVersion(locale));
      const response = await load(locale, version(locale));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(restChainResources(locale));
    },
  );
});
