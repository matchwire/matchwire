import type { TFunction } from "i18next";
import ICU from "i18next-icu";
import type { RouterContextProvider } from "react-router";
import { createI18nextMiddleware } from "remix-i18next";
import {
  DEFAULT_LOCALE,
  isSupportedLocale,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from "./config";
import { baseInitOptions, createI18nInstance } from "./instance";
import { resolveLocale } from "./locale";
import { RESOURCES } from "./resources.server";

/**
 * Server-side i18n wiring (ADR-0099).
 *
 * - `i18nextMiddleware` runs at root, resolves locale once per request, and places a per-request instance in
 *   context. Detection is centralized in `resolveLocale` (cookie > canonical URL hint > X-Facebook-Locale >
 *   Accept-Language > en), so remix-i18next never
 *   reaches its own detection chain (`order: ["custom"]`). Only `/api/locale` writes the cookie.
 * - Loaders/actions read `getLocale(context)` / `getInstance(context)`. Translation functions are not namespace
 *   bound; keys use explicit prefixes such as `auth:signin.title`, which i18next-cli can extract correctly.
 * - `getFixedTForRequest(request)` serves layers without middleware context, such as functions in
 *   `auth/*-actions.server.ts` that receive only a Request.
 */
export const [i18nextMiddleware, getLocaleString, getInstance] = createI18nextMiddleware({
  detection: {
    supportedLanguages: [...SUPPORTED_LOCALES],
    fallbackLanguage: DEFAULT_LOCALE,
    order: ["custom"],
    async findLocale({ request }) {
      return resolveLocale(request);
    },
  },
  i18next: { ...baseInitOptions(), resources: RESOURCES },
  plugins: [ICU],
});

/** Read the middleware-resolved locale, narrowed to `SupportedLocale`. */
export function getLocale(context: Readonly<RouterContextProvider>): SupportedLocale {
  const locale = getLocaleString(context);
  return isSupportedLocale(locale) ? locale : DEFAULT_LOCALE;
}

/** Module-level server instance; `getFixedT` provides read-only language binding. */
const serverInstance = createI18nInstance({ lng: DEFAULT_LOCALE, resources: RESOURCES });

/**
 * Bind `t` to a Request locale without binding a namespace; callers use explicitly prefixed keys such as
 * `auth:…`. Non-route server layers, including functions called directly by integration tests, use this.
 */
export function getFixedTForRequest(request: Request): TFunction {
  return serverInstance.getFixedT(resolveLocale(request));
}

/** Explicit-locale server renderer boundary for auth mail composition. */
export function getFixedTForLocale(locale: SupportedLocale): TFunction {
  return serverInstance.getFixedT(locale);
}

/**
 * Fixed `t` for layers without request context, such as APIErrors thrown in better-auth hooks. Raw
 * `/api/auth/*` responses structurally lack locale inputs and therefore use the product's fixed **ja** default.
 * UI actions remap refusal codes and resolve them in the request locale. This contract is separate from catalog
 * fallback.
 */
export function getRequestlessFixedT(): TFunction {
  return serverInstance.getFixedT("ja");
}
