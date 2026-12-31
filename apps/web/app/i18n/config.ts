/**
 * Shared client/server i18n constants (ADR-0099). This pure module is the single source for supported locales,
 * default, fallback chain, namespaces, and cookie name. Full conventions live in `docs/i18n.md`.
 */

// The import-free entry: this module rides every page's first script, and the package's main entry
// would bring every contract's validator with it.
import { DEFAULT_LOCALE, SUPPORTED_LOCALES, type SupportedLocale } from "@matchwire/schema/locale";

/** Thin compatibility re-export; @matchwire/schema is the locale contract owner. */
export { DEFAULT_LOCALE, SUPPORTED_LOCALES, type SupportedLocale };

/**
 * The fallback chain (ADR-0099) is target locale → en only. `scripts/check-i18n-catalogs.mjs` hard-fails blank
 * or missing values in every namespace for all four locales of its `CATALOG_LOCALES`. Do not restore the retired
 * ja fallback leg.
 */
export const FALLBACK_LOCALES = ["en"] as const satisfies readonly SupportedLocale[];

/** Catalog namespaces, grouped by functional domain and extended as each migration wave externalizes copy. */
export const I18N_NAMESPACES = [
  "common",
  "auth",
  "shell",
  "styleguide",
  "candidates",
  "interestRoom",
  "messages",
  "pipeline",
  "profile",
  "intent",
  "consent",
  "search",
  "applications",
  "jobs",
  "languages",
  "locations",
  "org",
  "evaluationRequests",
  "materialRequests",
  "home",
  "occupations",
  "workstyle",
  "salary",
  "availability",
  "decisions",
  "staffDecisions",
  "engagements",
  "reports",
  "settings",
  "staffAvailability",
  "conditions",
  "connections",
  "onboarding",
  "company",
  "import",
  "employerReport",
  "rewrite",
  "notifications",
] as const;

/** Locale cookie, usable anonymously and shared by both realms independently of ADR-0098 auth namespaces. */
export const LOCALE_COOKIE_NAME = "mw_locale";

/**
 * og:locale values per supported locale. Values intentionally match the site repo's `LOCALE_OG`
 * (matchwire-site) — the site cannot share this workspace, so the four static pairs are duplicated;
 * keep both in sync when a locale is added.
 */
export const OG_LOCALE = {
  en: "en_US",
  ja: "ja_JP",
  "zh-Hans": "zh_CN",
  "zh-Hant": "zh_TW",
} as const satisfies Record<SupportedLocale, string>;

export type OgLocaleValue = (typeof OG_LOCALE)[SupportedLocale];

export function isSupportedLocale(value: unknown): value is SupportedLocale {
  return (SUPPORTED_LOCALES as readonly unknown[]).includes(value);
}

/**
 * Locale resolution chain (self → fallbacks, deduplicated). This also defines the catalog slice sent to the
 * client; locales outside the chain enter neither bundle nor payload.
 */
export function localeChain(locale: SupportedLocale): SupportedLocale[] {
  const chain: SupportedLocale[] = [locale];
  for (const fallback of FALLBACK_LOCALES) {
    if (!chain.includes(fallback)) chain.push(fallback);
  }
  return chain;
}
