/**
 * Reads the `href` of the one `<a>` carrying `data-testid` in static markup,
 * independent of attribute order, with the markup's `&amp;` read back as `&` (the URL as
 * the browser follows it). Returns `undefined` when no such anchor exists.
 */
export function anchorHrefByTestId(markup: string, testId: string): string | undefined {
  const tag = (markup.match(/<a [^>]*>/g) ?? []).find((anchor) =>
    anchor.includes(`data-testid="${testId}"`),
  );
  return tag === undefined ? undefined : /href="([^"]*)"/.exec(tag)?.[1]?.replaceAll("&amp;", "&");
}

/** An `href="…"` attribute as static markup spells it (`&` → `&amp;`), for `toContain` pins over a helper-built URL. */
export function hrefAttr(href: string): string {
  return `href="${href.replaceAll("&", "&amp;")}"`;
}
