import type { i18n } from "i18next";
import { type ReactNode, useState } from "react";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { clientInstance } from "./client-catalog";
import { DEFAULT_LOCALE, type SupportedLocale } from "./config";
import type { CatalogTier } from "./entrance";
import { createI18nInstance, type ResourceBundle } from "./instance";

/**
 * Rendering i18n provider (ADR-0099). The root loader supplies `{ locale, i18nResources }` for the active locale
 * and fallback chain only — every namespace, or the entrance namespaces on a sign-up entrance. Server and client
 * synchronously create the same instance from the same loader data, structurally preventing hydration mismatch.
 * Locale switching performs document navigation (`/api/locale` → redirect → full SSR), so no client-side
 * language mutation path exists. The browser keeps its instance in `client-catalog.ts`, where the rest of an
 * entrance document's catalog is added before the first page outside the entrance renders.
 */
export function I18nProvider({
  locale,
  resources,
  tier,
  restHref,
  children,
}: {
  locale: SupportedLocale | undefined;
  resources: ResourceBundle | undefined;
  /** Absent (ErrorBoundary rendering, a test) means the catalog given is the whole of it. */
  tier?: CatalogTier | undefined;
  restHref?: string | null | undefined;
  children: ReactNode;
}) {
  const [instance] = useState<i18n>(() => {
    // If loader data is unavailable during ErrorBoundary rendering, keep the provider valid with en and an
    // empty catalog.
    const options = { lng: locale ?? DEFAULT_LOCALE, resources: resources ?? {} };
    if (typeof document === "undefined") {
      return createI18nInstance({ ...options, plugins: [initReactI18next] });
    }
    return clientInstance({
      locale: options.lng,
      resources: options.resources,
      tier: tier ?? "full",
      restHref: restHref ?? null,
    });
  });
  return <I18nextProvider i18n={instance}>{children}</I18nextProvider>;
}
