import type { TermComboboxHit } from "./ui/term-combobox";

/**
 * Shared `/api/skills` payload mapper for the three skill inputs (profile
 * bulk add, the job-posting lanes, the skill entry form): drops hits the
 * consumer already holds (`isExcluded` judges the hit's display — each
 * caller's closure owns the `normalizeSkillTerm` fold, so no second
 * normalization implementation lives here) and maps the route's `{display}`
 * rows to combobox hits keyed and matched on the display itself.
 */
export function parseSkillHits(
  data: unknown,
  isExcluded: (display: string) => boolean,
): TermComboboxHit[] {
  const payload = data as { hits?: Array<{ display: string }> } | undefined;
  return (payload?.hits ?? [])
    .filter((hit) => !isExcluded(hit.display))
    .map((hit) => ({ id: hit.display, label: hit.display, matchTexts: [hit.display] }));
}
