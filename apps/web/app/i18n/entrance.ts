import { I18N_NAMESPACES, type SupportedLocale } from "./config";

/**
 * The sign-up entrances and the catalog tier they are served (ADR-0099). A document for one of these
 * paths carries only `ENTRANCE_NAMESPACES` of the core catalog; every other document carries every
 * namespace. The rest of the catalog reaches an entrance visitor once, before the first page outside
 * the entrance renders (`client-catalog.ts`). Client-safe: the root loader, the browser and the tests
 * read the same lists. The lists are the core's: what an EE web module adds is known to the server
 * alone (`resources.server.ts`).
 */

/** Exact paths, as `routes.ts` spells them with a leading slash. A path not listed here is served whole. */
export const ENTRANCE_PATHS = [
  "/signin",
  "/welcome",
  "/reset-password",
  "/org/signin",
  "/org/signup",
  "/org/signup/verify",
] as const;

type Namespace = (typeof I18N_NAMESPACES)[number];

/**
 * What the entrance pages and the root's residents speak while an entrance page is on screen. Not a
 * choice: `entrance.test.ts` derives the set from the sources and fails when the two differ.
 */
export const ENTRANCE_NAMESPACES = [
  "common",
  "auth",
  "shell",
  "settings",
] as const satisfies readonly Namespace[];

/** Every namespace the entrance tier leaves out, in catalog order. */
export const REST_NAMESPACES: readonly Namespace[] = I18N_NAMESPACES.filter(
  (namespace) => !(ENTRANCE_NAMESPACES as readonly string[]).includes(namespace),
);

export type CatalogTier = "entrance" | "full";

/** The router matches a path with or without its trailing slash; so does the registry. */
export function isEntrancePath(pathname: string): boolean {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return (ENTRANCE_PATHS as readonly string[]).includes(normalized);
}

export function catalogTierFor(pathname: string): CatalogTier {
  return isEntrancePath(pathname) ? "entrance" : "full";
}

/** The rest catalog's address. `version` names the content, so the response never changes under a URL. */
export function restCatalogHref(locale: SupportedLocale, version: string): string {
  return `/api/i18n/${locale}/${version}`;
}

/** What the rest catalog's route declares for a successful answer: the address names the content. */
export const REST_CATALOG_CACHE_CONTROL = "public, max-age=31536000, immutable";

/** The one path shape the rest catalog is served at — the indexing policy reads it to allow caching. */
export function isRestCatalogPath(pathname: string): boolean {
  return /^\/api\/i18n\/[A-Za-z-]+\/[0-9a-f]{16}$/.test(pathname);
}
