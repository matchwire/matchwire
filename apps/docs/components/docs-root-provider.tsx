"use client";

import { zhCN } from "@fumadocs/language/zh-cn";
import { zhTW } from "@fumadocs/language/zh-tw";
import { IntentLink } from "@/components/intent-link";
import type { DocsLocale, LocaleAvailability } from "@/lib/i18n";
import { fragment, destination, localeNames, selectLocaleUrl } from "@/lib/i18n";
import jaTranslations from "@/lib/translations/ja.json";
import { RootProvider } from "fumadocs-ui/provider/next";
import { usePathname, useRouter } from "next/navigation";
import { type ReactNode, useEffect, useState } from "react";

const translations = {
  ja: jaTranslations,
  "zh-Hans": zhCN().value,
  "zh-Hant": zhTW().value,
} satisfies Partial<Record<DocsLocale, Record<string, string | undefined>>>;

// The search button's shortcut hint. Fumadocs's default renders "⌘" on the
// server and swaps it for "Ctrl" after hydration on Windows and Linux, which
// widens the hint and moves it sideways on every page there. Both
// labels sit in one grid cell, so the hint is as wide as the wider label from
// the first paint and only the visible one changes.
function ModifierKey() {
  const [ctrl, setCtrl] = useState(false);
  useEffect(() => {
    if (/Windows|Linux/i.test(window.navigator.userAgent)) setCtrl(true);
  }, []);
  return (
    <span className="inline-grid justify-items-center">
      <span className={`[grid-area:1/1] ${ctrl ? "invisible" : ""}`}>⌘</span>
      <span className={`[grid-area:1/1] ${ctrl ? "" : "invisible"}`}>Ctrl</span>
    </span>
  );
}

const SEARCH_HOT_KEYS = [
  { key: (event: KeyboardEvent) => event.metaKey || event.ctrlKey, display: <ModifierKey /> },
  { key: "k", display: "K" },
];

export function DocsRootProvider({
  children,
  locale,
  availability,
}: {
  children: ReactNode;
  locale: DocsLocale;
  availability: LocaleAvailability[];
}) {
  const pathname = usePathname();
  const router = useRouter();
  const active = availability.find((entry) => entry.locale === locale);

  // The page says when it can take input. An effect runs only after
  // the root has committed on the client, so the server's HTML never carries
  // the attribute; a key or click that lands before that commit is dropped,
  // and the control it was aimed at stays as the server drew it. This speaks
  // for the whole page only while no Suspense boundary sits between this
  // provider and a control: a boundary hydrates after the root commits.
  useEffect(() => {
    document.documentElement.dataset.hydrated = "true";
  }, []);

  useEffect(() => {
    function focusHeading() {
      if (location.pathname !== pathname) return;
      const id = fragment(location.hash);
      const heading = id ? document.getElementById(id) : null;
      if (heading?.closest("article")) {
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
        heading.scrollIntoView();
      }
    }
    focusHeading();
    window.addEventListener("hashchange", focusHeading);
    return () => window.removeEventListener("hashchange", focusHeading);
  }, [pathname]);

  async function changeLocale(nextLocale: string) {
    const target = availability.find((entry) => entry.locale === nextLocale);
    if (!target || !active) return;
    const url = new URL(location.href);
    const id = fragment(url.hash);
    if (!id) {
      router.push(destination(url, selectLocaleUrl(url.pathname, active, target)));
      return;
    }
    const { switchBookmark } = await import("@/lib/switch-bookmark");
    if (location.href !== url.href) return;
    router.push(
      switchBookmark(url, active, target, !!document.getElementById(id)?.closest("article")),
    );
  }

  return (
    <RootProvider
      components={{ Link: IntentLink }}
      // The dialog's script is fetched by the first open, not by the page load.
      search={{ preload: false, hotKey: SEARCH_HOT_KEYS }}
      i18n={{
        locale,
        locales: availability.map((entry) => ({
          locale: entry.locale,
          name: localeNames[entry.locale],
        })),
        onLocaleChange: changeLocale,
        translations: translations[locale as keyof typeof translations],
      }}
    >
      {children}
    </RootProvider>
  );
}
