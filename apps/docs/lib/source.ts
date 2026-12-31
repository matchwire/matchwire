import { docs } from "@/.source/server";
import {
  docsI18n,
  deriveLocaleAvailability,
  type DocsLocale,
  metadataAlternatesFromAvailability,
  nativePageUrl,
} from "@/lib/i18n";
import { toolPageSlugs } from "@/lib/mcp-page-model";
import { mcpTools } from "@/lib/mcp-tools";
import { loader } from "fumadocs-core/source";

// Fumadocs owns the manual. The same route serves generated tool pages.
export const source = loader(docs.toFumadocsSource(), {
  baseUrl: "/docs",
  i18n: docsI18n,
});

function firstPageUrl(
  nodes: ReturnType<typeof source.getPageTree>["children"],
): string | undefined {
  for (const node of nodes) {
    if (node.type === "page") return node.url;
    if (node.type === "folder") {
      if (node.index) return node.index.url;
      const nested = firstPageUrl(node.children);
      if (nested) return nested;
    }
  }
}

const landing = (locale: DocsLocale) => firstPageUrl(source.getPageTree(locale).children);

// Only manual pages appear in the sidebar, search and switcher's URL table.
export const manualAvailability = deriveLocaleAvailability(
  (locale) => source.getPages(locale),
  landing,
);

// The route, links, sitemap and versions share one inventory. Keep the tool
// URLs out of manualAvailability, which travels to the browser on every page.
export const localeAvailability = deriveLocaleAvailability((locale) => {
  const manual = source.getPages(locale);
  const tools = toolPageSlugs(
    mcpTools[locale],
    manual.map((page) => page.slugs),
  );
  return [...manual, ...tools.map((slugs) => ({ slugs }))];
}, landing);

export function resolveDocsHref(href: string, locale: DocsLocale): string {
  if (!href.startsWith("/docs")) return href;
  const match = href.match(/^\/docs(?:\/([^?#]*))?([?#].*)?$/);
  if (!match) return href;
  const slugs = match[1]?.split("/").filter(Boolean) ?? [];
  const suffix = match[2] ?? "";
  const native = nativePageUrl(localeAvailability, locale, slugs);
  if (native) return `${native}${suffix}`;
  throw new Error(`Missing ${locale} translation for ${href}`);
}

export function metadataAlternates(locale: DocsLocale, slugs: readonly string[]) {
  return metadataAlternatesFromAvailability(localeAvailability, locale, slugs);
}
