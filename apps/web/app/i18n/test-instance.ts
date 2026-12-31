import type { i18n } from "i18next";
import type { SupportedLocale } from "./config";
import { createI18nInstance } from "./instance";
import { clientChainResources } from "./resources.server";

export function localeTestInstance(locale: SupportedLocale): i18n {
  return createI18nInstance({ lng: locale, resources: clientChainResources(locale) });
}

/**
 * Ja-pinned test instance (`docs/i18n.md`, "pinning the test harness to ja"). Unit/component tests render the
 * real ja catalog so Japanese assertions remain stable after catalog migration. Test-only: app code must not
 * import this module; the complete locale bundle stays in `*.server` files.
 */
export function jaTestInstance(): i18n {
  return localeTestInstance("ja");
}

/** Unit-test instance for en using the real catalog and production fallback chain. */
export function enTestInstance(): i18n {
  return localeTestInstance("en");
}
