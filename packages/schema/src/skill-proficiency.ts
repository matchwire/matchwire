import { en } from "./locales/en";
import { ja } from "./locales/ja";
import { zhHans } from "./locales/zh-Hans";
import { zhHant } from "./locales/zh-Hant";
import { DEFAULT_LOCALE, type SupportedLocale, supportedLocaleSchema } from "./person-settings";

/**
 * Profiles store seven proficiency levels. The editor and the fit report must use the
 * same five labels so the company sees the tier the candidate chose. Keep the tier digit
 * at the start of each localized label so readers can compare tiers across languages.
 */

/** The five candidate-facing tiers, in order. */
export const SKILL_PROFICIENCY_TIERS = [1, 2, 3, 4, 5] as const;
export type SkillProficiencyTier = (typeof SKILL_PROFICIENCY_TIERS)[number];

/** mw7 level (index 1..7) → candidate-facing tier: `1,2,3,3,4,4,5`. */
const MW7_TO_TIER: readonly SkillProficiencyTier[] = [1, 2, 3, 3, 4, 4, 5];

/** Candidate-facing tier (index 1..5) → the compatible mw7 level: `1,2,4,6,7`. */
const TIER_TO_MW7: readonly number[] = [1, 2, 4, 6, 7];

/** The five tier names per locale — the text the editor's options show and the materials write. */
export const SKILL_PROFICIENCY_TIER_LABELS: Readonly<
  Record<SupportedLocale, readonly [string, string, string, string, string]>
> = {
  en: en.skillProficiency,
  ja: ja.skillProficiency,
  "zh-Hans": zhHans.skillProficiency,
  "zh-Hant": zhHant.skillProficiency,
};

/** The candidate-facing tier a stored mw7 level shows as (an out-of-range level is clamped). */
export function skillProficiencyTierOf(level: number): SkillProficiencyTier {
  const index = Math.min(Math.max(Math.trunc(level), 1), 7) - 1;
  return MW7_TO_TIER[index] ?? 5;
}

/** The mw7 level a candidate-facing tier is stored as. */
export function mw7LevelOfSkillProficiencyTier(tier: SkillProficiencyTier): number {
  return TIER_TO_MW7[tier - 1] ?? 7;
}

/** The five tier names in the given locale (an unknown locale reads the default one). */
export function skillProficiencyTierLabels(
  locale: string,
): readonly [string, string, string, string, string] {
  const parsed = supportedLocaleSchema.safeParse(locale);
  return SKILL_PROFICIENCY_TIER_LABELS[parsed.success ? parsed.data : DEFAULT_LOCALE];
}

/** The name of the tier a stored mw7 level shows as, in the given locale. */
export function skillProficiencyTierLabel(level: number, locale: string): string {
  const labels = skillProficiencyTierLabels(locale);
  const tierIndex = skillProficiencyTierOf(level) - 1;
  return labels[tierIndex] ?? labels[4];
}
