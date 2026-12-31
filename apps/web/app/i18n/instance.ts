import {
  createInstance,
  type i18n,
  type InitOptions,
  type Module,
  type ResourceLanguage,
} from "i18next";
import ICU from "i18next-icu";
import { FALLBACK_LOCALES, I18N_NAMESPACES, type SupportedLocale } from "./config";

/**
 * Shared i18next-instance factory (ADR-0099). Per-request server instances, SSR/client rendering instances in
 * `provider.tsx`, and tests share one initialization policy. All values parse as ICU MessageFormat;
 * argument-free strings render verbatim.
 */

/** Locale-specific catalog bundle; subsets are valid because clients receive only their resolution chain. */
export type ResourceBundle = Partial<Record<SupportedLocale, ResourceLanguage>>;

export function baseInitOptions(): InitOptions {
  return {
    fallbackLng: [...FALLBACK_LOCALES],
    defaultNS: "common",
    ns: [...I18N_NAMESPACES],
    // Empty strings represent untranslated values and fall through; never render them directly.
    returnEmptyString: false,
    // React escapes output; it owns this XSS boundary.
    interpolation: { escapeValue: false },
    // Catalogs are inline with no asynchronous backend, so initialization never suspends.
    react: { useSuspense: false },
  };
}

/**
 * Return a synchronously initialized instance (`initAsync: false`); inline resources require no asynchronous
 * loading.
 */
export function createI18nInstance(options: {
  lng: SupportedLocale;
  resources: ResourceBundle;
  plugins?: Module[];
}): i18n {
  const instance = createInstance();
  instance.use(ICU);
  for (const plugin of options.plugins ?? []) instance.use(plugin);
  void instance.init({
    ...baseInitOptions(),
    lng: options.lng,
    resources: options.resources,
    initAsync: false,
  });
  return instance;
}
