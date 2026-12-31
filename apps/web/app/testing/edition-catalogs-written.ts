import type { WebCatalogContribution } from "@matchwire/edition";
import { oneWebCatalog } from "@matchwire/edition/testing";
import { EDITION_WEB_CATALOGS_KEY, editionWebCatalogsDefine } from "../../edition-web-catalogs";
import { SUPPORTED_LOCALES } from "../i18n/config";

/**
 * Test-only: what a build made with an EE web module wrote for the server,
 * for the tests that read it back. App code must not import this module.
 */

/** What `import.meta.env.MW_EDITION_WEB_CATALOGS` holds in a build made with these entries. */
export function writtenEditionCatalogs(entries: readonly unknown[]): string {
  const define = editionWebCatalogsDefine(
    { MW_EE_WEB_MODULE: "test-ee-web-module" },
    entries as readonly WebCatalogContribution[],
  );
  return JSON.parse(define[EDITION_WEB_CATALOGS_KEY] ?? "") as string;
}

/** The single-item fake in the app's languages: `testEeCatalog`, travelling with the rest. */
export function restCatalogFake(): WebCatalogContribution {
  return oneWebCatalog(SUPPORTED_LOCALES);
}

/** The same fake under another name, declared for the sign-up entrance. */
export function entranceCatalogFake(): WebCatalogContribution {
  return { ...oneWebCatalog(SUPPORTED_LOCALES), namespace: "testEeEntrance", tier: "entrance" };
}
