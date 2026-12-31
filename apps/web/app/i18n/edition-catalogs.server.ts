import type { SupportedLocale } from "./config";
import type { ResourceBundle } from "./instance";

/**
 * The catalog namespaces the EE web module added to this build
 * (../../edition-web-catalogs.ts checks and writes them), joined to the core
 * catalog.
 *
 * Server-only: the value is substituted into this module when the app is
 * built, for the server's code alone, and nothing the browser loads imports
 * it. A build made without `MW_EE_WEB_MODULE` wrote nothing, and its catalog
 * is the core catalog itself.
 */

/** Read what a build wrote. A value that is not a list means a broken build, and throws. */
export function parseEditionCatalogs(written: unknown): readonly unknown[] {
  if (written === undefined || written === "") return [];
  let entries: unknown;
  try {
    entries = JSON.parse(written as string);
  } catch (error) {
    throw new Error("The EE web module catalogs written into this build are not JSON.", {
      cause: error,
    });
  }
  if (!Array.isArray(entries)) {
    throw new Error("The EE web module catalogs written into this build are not a list.");
  }
  return entries;
}

/** What the build this server is running wrote. */
export function editionCatalogs(): readonly unknown[] {
  return parseEditionCatalogs(import.meta.env.MW_EDITION_WEB_CATALOGS);
}

/** The core catalog with the written namespaces joined, and which tier each of those travels in. */
export interface JoinedCatalog {
  readonly resources: Required<ResourceBundle>;
  /** The joined namespaces the sign-up entrance documents carry, in the order written. */
  readonly entranceNamespaces: readonly string[];
  /** The joined namespaces that travel with the rest, in the order written. */
  readonly restNamespaces: readonly string[];
}

function isCatalogObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function refuse(detail: string): never {
  throw new Error(
    `The EE web module catalogs written into this build do not join this server's catalog: ${detail}`,
  );
}

/**
 * Join the written namespaces to the core catalog, language by language.
 * Nothing written: the core catalog itself, the same object. Otherwise a new
 * object per language, and the core catalog is not written to.
 *
 * The build refuses a bundle before it writes one, so what is read here has
 * passed its check. This is the last stop behind that one, for the two things
 * a join would otherwise settle in silence: a name the catalog already holds
 * — a core namespace's, one joined a moment ago, or one every object answers
 * to — where whichever side came last would win, and a language without
 * content, where a namespace would go missing for that language's readers.
 * Either throws.
 */
export function joinEditionCatalogs(
  core: Required<ResourceBundle>,
  written: readonly unknown[],
): JoinedCatalog {
  if (written.length === 0) return { resources: core, entranceNamespaces: [], restNamespaces: [] };
  const locales = Object.keys(core) as SupportedLocale[];
  const resources = Object.fromEntries(
    locales.map((locale) => [locale, { ...core[locale] }]),
  ) as Required<ResourceBundle>;
  const entranceNamespaces: string[] = [];
  const restNamespaces: string[] = [];
  written.forEach((entry, index) => {
    const { namespace, tier, locales: held } = isCatalogObject(entry) ? entry : {};
    if (typeof namespace !== "string" || !isCatalogObject(held)) {
      refuse(`item ${index} is not a namespace entry.`);
    }
    for (const locale of locales) {
      // `in`, not an own-key test: a name every object has is taken too.
      if (namespace in resources[locale]) {
        refuse(`the ${locale} catalog already holds "${namespace}" (item ${index}).`);
      }
      const content = held[locale];
      if (!isCatalogObject(content)) {
        refuse(`"${namespace}" has no ${locale} catalog (item ${index}).`);
      }
      resources[locale][namespace] = content as Required<ResourceBundle>[SupportedLocale][string];
    }
    (tier === "entrance" ? entranceNamespaces : restNamespaces).push(namespace);
  });
  return { resources, entranceNamespaces, restNamespaces };
}
