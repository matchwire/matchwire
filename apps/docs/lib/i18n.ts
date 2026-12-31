import names from "../messages/locale-names.json" with { type: "json" };
import { defineI18n } from "fumadocs-core/i18n";

export const docsLocales = ["en", "ja", "zh-Hans", "zh-Hant"] as const;
export type DocsLocale = (typeof docsLocales)[number];
export const docsOrigin = "https://matchwire.dev";

export const docsI18n = defineI18n({
  languages: [...docsLocales],
  defaultLanguage: "en",
  parser: "dir",
  hideLocale: "default-locale",
  fallbackLanguage: null,
});

export const localeNames: Record<DocsLocale, string> = names;

export interface LocaleAvailability {
  locale: DocsLocale;
  landing: string;
  pages: Record<string, string>;
}

export function isDocsLocale(value: string): value is DocsLocale {
  return docsLocales.some((locale) => locale === value);
}

export function homeUrl(locale: DocsLocale): string {
  return locale === docsI18n.defaultLanguage ? "/" : `/${locale}`;
}

export function docsUrl(locale: DocsLocale, slugs: readonly string[]): string {
  const prefix = locale === docsI18n.defaultLanguage ? "" : `/${locale}`;
  return `${prefix}/docs${slugs.length === 0 ? "" : `/${slugs.join("/")}`}`;
}

function pageKey(slugs: readonly string[]): string {
  return slugs.join("/");
}

export function nativePageUrl(
  availability: readonly LocaleAvailability[],
  locale: DocsLocale,
  slugs: readonly string[],
): string | undefined {
  return availability.find((entry) => entry.locale === locale)?.pages[pageKey(slugs)];
}

export function deriveLocaleAvailability(
  getPages: (locale: DocsLocale) => readonly { slugs: readonly string[] }[],
  getLanding: (locale: DocsLocale) => string | undefined,
): LocaleAvailability[] {
  return docsLocales.flatMap((locale) => {
    const pages = getPages(locale);
    if (pages.length === 0) return [];
    const landing = getLanding(locale);
    if (!landing) return [];
    return [
      {
        locale,
        landing,
        pages: Object.fromEntries(
          pages.map((page) => [pageKey(page.slugs), docsUrl(locale, page.slugs)]),
        ),
      },
    ];
  });
}

export function metadataAlternatesFromAvailability(
  availability: readonly LocaleAvailability[],
  locale: DocsLocale,
  slugs: readonly string[],
) {
  const languages = Object.fromEntries(
    docsLocales
      .map((candidate) => [candidate, nativePageUrl(availability, candidate, slugs)] as const)
      .filter((entry): entry is readonly [DocsLocale, string] => entry[1] !== undefined)
      .map(([candidate, path]) => [candidate, new URL(path, docsOrigin).href]),
  );
  const canonical = nativePageUrl(availability, locale, slugs);
  if (!canonical) throw new Error(`missing native docs page: ${locale}/${pageKey(slugs)}`);
  return { canonical: new URL(canonical, docsOrigin).href, languages };
}

export function sitemapFromAvailability(availability: readonly LocaleAvailability[]) {
  return availability.flatMap(({ locale, pages }) =>
    Object.keys(pages).map((key) => {
      const pageSlugs = key === "" ? [] : key.split("/");
      const { canonical, languages } = metadataAlternatesFromAvailability(
        availability,
        locale,
        pageSlugs,
      );
      return { url: canonical, alternates: { languages } };
    }),
  );
}

export function selectLocaleUrl(
  pathname: string,
  current: Pick<LocaleAvailability, "pages">,
  target: Pick<LocaleAvailability, "landing" | "pages">,
): string {
  const key = Object.entries(current.pages).find(([, url]) => url === pathname)?.[0];
  if (key !== undefined && target.pages[key]) return target.pages[key];
  // The switcher carries only the manual pages. Every tool has the same
  // name under each translated MCP index.
  const index = current.pages.mcp;
  if (index && target.pages.mcp && pathname.startsWith(`${index}/`)) {
    const name = pathname.slice(index.length + 1);
    if (/^[a-z0-9_]+$/.test(name)) return `${target.pages.mcp}/${name}`;
  }
  return target.landing;
}

export const searchLocaleMap = {
  ja: "cjk",
  "zh-Hans": "cjk",
  "zh-Hant": "cjk",
} as const;

export function requestedDocsLocale(url: string): DocsLocale | undefined {
  const locale = new URL(url).searchParams.get("locale");
  return locale && isDocsLocale(locale) ? locale : undefined;
}

export function fragment(hash: string): string | undefined {
  try {
    return decodeURIComponent(hash.slice(1));
  } catch {
    return undefined;
  }
}

// Keep only the context the manual uses. An invitation or a credential
// on an incoming URL must not travel with the reader.
export function destination(url: URL, path: string, id?: string): string {
  const query = new URLSearchParams();
  for (const [key, value] of url.searchParams) {
    if (
      ["q", "query", "search", "source", "utm_source", "utm_medium", "utm_campaign"].includes(key)
    )
      query.append(key, value);
  }
  return path + (query.size ? `?${query}` : "") + (id ? `#${encodeURIComponent(id)}` : "");
}
