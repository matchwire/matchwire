import {
  destination,
  docsLocales,
  fragment,
  type LocaleAvailability,
  selectLocaleUrl,
} from "./i18n.ts";
import translatedHeadings from "./translated-headings.json" with { type: "json" };

const headings: Record<string, string[][]> = translatedHeadings;

export function switchBookmark(
  url: URL,
  current: LocaleAvailability,
  target: LocaleAvailability,
  visibleId: boolean,
) {
  const { pathname } = url;
  const path = selectLocaleUrl(pathname, current, target);
  const id = visibleId && fragment(url.hash);
  if (!id) return destination(url, path);
  const key = Object.keys(current.pages).find((key) => current.pages[key] === pathname);
  const translated =
    key !== undefined && target.pages[key]
      ? headings[key]?.find((row) => row[docsLocales.indexOf(current.locale)] === id)?.[
          docsLocales.indexOf(target.locale)
        ]
      : undefined;
  // The generated index and schema headings have the same IDs in every language.
  if (
    current.pages.mcp &&
    target.pages.mcp &&
    (key === "mcp" || path.startsWith(`${target.pages.mcp}/`))
  )
    return destination(url, path, translated ?? id);
  return destination(url, path, translated);
}
