/**
 * Product-wide locale vocabulary (ADR-0099).
 *
 * A separate entry (`@matchwire/schema/locale`) with no imports: a browser bundle that needs only the
 * locale names reads them here and never pulls the contracts' validators along.
 */
export const SUPPORTED_LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"] as const;

export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

/** No-signal and defensive fallback locale. */
export const DEFAULT_LOCALE: SupportedLocale = "en";
