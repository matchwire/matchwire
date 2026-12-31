import type { LanguageFluency } from "./language-catalog";
import { en } from "./locales/en";
import { ja } from "./locales/ja";
import { zhHans } from "./locales/zh-Hans";
import { zhHant } from "./locales/zh-Hant";
import { DEFAULT_LOCALE, type SupportedLocale, supportedLocaleSchema } from "./person-settings";

/**
 * Keep the five stored levels independent of localized labels. Use the same labels in the
 * editor and when formatting evidence for assessments (ADR-0174).
 */
export const LANGUAGE_FLUENCY_LABELS: Readonly<
  Record<SupportedLocale, Readonly<Record<LanguageFluency, string>>>
> = {
  en: en.languageFluency,
  ja: ja.languageFluency,
  "zh-Hans": zhHans.languageFluency,
  "zh-Hant": zhHant.languageFluency,
};

/** The five rung names in the given locale (an unknown locale reads the default one). */
export function languageFluencyLabels(locale: string): Readonly<Record<LanguageFluency, string>> {
  const parsed = supportedLocaleSchema.safeParse(locale);
  return LANGUAGE_FLUENCY_LABELS[parsed.success ? parsed.data : DEFAULT_LOCALE];
}

export function languageFluencyLabel(tier: LanguageFluency, locale: string): string {
  return languageFluencyLabels(locale)[tier];
}
