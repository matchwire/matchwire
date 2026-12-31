/**
 * Escape `%`, `_` and `\` so a search term is a literal LIKE substring.
 * One home for every reader that narrows by a caller-typed fragment
 * (organization name search, the members and invites tabs, the term
 * censuses) — the pattern is always bound as a parameter, never spliced.
 */
export function escapeLikePattern(s: string): string {
  return s.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}
