import type { i18n } from "i18next";
import { initReactI18next } from "react-i18next";
import { isSupportedLocale, type SupportedLocale } from "./config";
import { type CatalogTier, isEntrancePath, REST_NAMESPACES } from "./entrance";
import { createI18nInstance, type ResourceBundle } from "./instance";

/**
 * The browser's one rendering instance and the rest of its catalog (ADR-0099).
 *
 * A document that opened on a sign-up entrance holds the entrance namespaces only. Before the first
 * page outside the entrance renders, the root's client middleware waits here for the rest — one
 * request, for the address the document's loader named — and adds it to the same instance the page
 * renders with. The locale never changes on the way: the rest is the same chain the document was
 * rendered in. A request that fails leaves the catalog as it was; `whole-catalog-gate.tsx` then sends the
 * browser to the destination as a document, which the server renders whole.
 *
 * The server never reaches this state: it builds an instance per request (`provider.tsx`).
 */

type ClientCatalog = {
  instance: i18n;
  /** The loader's own object: a document has one, and it stays the same object while the document lives. */
  source: ResourceBundle;
  /**
   * The namespaces the document brought, per locale, listed when the document opened: the instance
   * stores the loader's objects themselves, so `source` itself grows as resources are added.
   */
  brought: ReadonlyMap<string, ReadonlySet<string>>;
  /** True once every namespace is in the instance — from the start for a document served whole. */
  whole: boolean;
  restHref: string | null;
  inFlight: Promise<boolean> | null;
};

let catalog: ClientCatalog | null = null;

/**
 * The browser's instance, created from the document's loader data on first render and kept. Asked
 * again with the same loader data (a re-render, a remount), it answers with the instance it holds.
 */
export function clientInstance(options: {
  locale: SupportedLocale;
  resources: ResourceBundle;
  tier: CatalogTier;
  restHref: string | null;
}): i18n {
  if (catalog !== null && catalog.source === options.resources) return catalog.instance;
  catalog = {
    source: options.resources,
    brought: new Map(
      Object.entries(options.resources).map(([locale, namespaces]) => [
        locale,
        new Set(Object.keys(namespaces ?? {})),
      ]),
    ),
    instance: createI18nInstance({
      lng: options.locale,
      resources: options.resources,
      plugins: [initReactI18next],
    }),
    whole: options.tier === "full",
    restHref: options.restHref,
    inFlight: null,
  };
  return catalog.instance;
}

/** Whether a page outside the entrance can render: nothing is known to be missing. */
export function catalogIsWhole(): boolean {
  return catalog === null || catalog.whole;
}

function isCatalogObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The response must be the rest, whole: every locale a supported one, every rest namespace of the
 * core present, and every namespace it carries a catalog. It may carry namespaces this script has
 * no list of, and those are taken in with the rest: the core list is the least a response holds,
 * not all it may hold.
 */
function parseRest(body: unknown): ResourceBundle | null {
  if (!isCatalogObject(body)) return null;
  const locales = Object.keys(body);
  if (locales.length === 0) return null;
  for (const locale of locales) {
    const namespaces = body[locale];
    if (!isSupportedLocale(locale) || !isCatalogObject(namespaces)) return null;
    for (const namespace of REST_NAMESPACES) {
      if (!isCatalogObject(namespaces[namespace])) return null;
    }
    for (const catalog of Object.values(namespaces)) {
      if (!isCatalogObject(catalog)) return null;
    }
  }
  return body as ResourceBundle;
}

/**
 * How long a navigation waits for the rest. An answer that never comes must not hold the visitor on
 * the entrance: past this the request counts as failed and the destination opens as a document.
 */
export const REST_CATALOG_TIMEOUT_MS = 8_000;

async function fetchRest(held: ClientCatalog): Promise<boolean> {
  if (held.restHref === null) return false;
  try {
    const response = await fetch(held.restHref, {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(REST_CATALOG_TIMEOUT_MS),
    });
    if (!response.ok) return false;
    const rest = parseRest(await response.json());
    if (rest === null) return false;
    for (const [locale, namespaces] of Object.entries(rest)) {
      for (const [namespace, catalog] of Object.entries(namespaces)) {
        // The rest adds namespaces. One the document brought stays as the document brought it.
        if (held.brought.get(locale)?.has(namespace)) continue;
        held.instance.addResourceBundle(locale, namespace, catalog, true, true);
      }
    }
    held.whole = true;
    return true;
  } catch {
    return false;
  }
}

/** Bring the rest in. One request however many callers wait; a failure is asked again next time. */
export function ensureWholeCatalog(): Promise<boolean> {
  const held = catalog;
  if (held === null || held.whole) return Promise.resolve(true);
  if (held.inFlight !== null) return held.inFlight;
  const attempt = fetchRest(held).finally(() => {
    held.inFlight = null;
  });
  held.inFlight = attempt;
  return attempt;
}

/**
 * The root's client middleware. The rest is requested beside the destination's own data and the
 * destination commits only after both arrived. A destination inside the entrance waits for nothing.
 */
export async function wholeCatalogBeforeLeavingEntrance<Result>(
  { request }: { request: Request },
  next: () => Promise<Result>,
): Promise<Result> {
  if (isEntrancePath(new URL(request.url).pathname)) return next();
  const rest = ensureWholeCatalog();
  const result = await next();
  await rest;
  return result;
}
