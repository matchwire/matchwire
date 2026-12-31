import type { WebCatalogContribution } from "../slots/web-catalogs";

/**
 * One catalog namespace to put in a bundle: `[oneWebCatalog(locales)]`. Its
 * name is always `testEeCatalog`, in the tier that travels with the rest of
 * the catalog, and in each language it holds the one key `word`, whose value
 * names the language: `test-ee word (ja)`. `locales` is the caller's: the
 * languages the web app speaks are the app's to list, and an entry has to
 * carry every one of them. Each call returns new plain objects. It holds
 * nothing to call, so it has no `calls`.
 */
export function oneWebCatalog(locales: readonly string[]): WebCatalogContribution {
  return {
    namespace: "testEeCatalog",
    locales: Object.fromEntries(
      locales.map((locale) => [locale, { word: `test-ee word (${locale})` }]),
    ),
  };
}
