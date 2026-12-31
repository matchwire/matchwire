/**
 * The class list of the one opening tag carrying `data-testid` in static markup,
 * independent of attribute order; `undefined` when no such tag was drawn, so a
 * pin over an undrawn face fails instead of passing over nothing.
 */
export function classesByTestId(markup: string, testId: string): string[] | undefined {
  const tag = (markup.match(/<[a-z][^>]*>/g) ?? []).find((candidate) =>
    candidate.includes(`data-testid="${testId}"`),
  );
  if (tag === undefined) return undefined;
  return /class="([^"]*)"/.exec(tag)?.[1]?.split(/\s+/) ?? [];
}

/** The class list of every `<a>` inside the `tagName` element carrying `data-testid`. */
export function linkClassesInside(markup: string, testId: string, tagName: string): string[][] {
  const start = markup.indexOf(`data-testid="${testId}"`);
  if (start === -1) return [];
  const end = markup.indexOf(`</${tagName}>`, start);
  const inner = markup.slice(markup.indexOf(">", start) + 1, end === -1 ? undefined : end);
  return (inner.match(/<a [^>]*>/g) ?? []).map(
    (tag) => /class="([^"]*)"/.exec(tag)?.[1]?.split(/\s+/) ?? [],
  );
}

/** A text link alone on its line (D-212): the `inline-link` face on a box `coarse-hit-target` grows to 44×44. */
export const STANDALONE_LINK_BOX = ["inline-link", "coarse-hit-target", "inline-flex"] as const;

/** The classes that would make a link inside a sentence a box that cannot wrap with it. */
export const BOX_ONLY_CLASSES = ["coarse-hit-target", "inline-flex", "flex"] as const;

/**
 * The gate faces' sentence-following sign-out (D-273): the quiet muted,
 * underlined face on a box `coarse-hit-target` grows to 44×44 — never the
 * wire-coloured `inline-link`.
 */
export const QUIET_EXIT_BOX = [
  "coarse-hit-target",
  "inline-flex",
  "items-center",
  "text-fg-muted",
  "underline",
  "underline-offset-2",
] as const;
