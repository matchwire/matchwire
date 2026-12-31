import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import { SUPPORTED_LOCALES, type SupportedLocale } from "../../i18n/config";
import { cn, FOCUS_RING } from "../ui/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { CheckIcon, ChevronDownIcon } from "../ui/icons";

/**
 * Locale switcher for shell headers and shell-free authentication pages
 * (ADR-0099). A native POST to `/api/locale` redirects through document
 * navigation for a full SSR render; catalogs are not swapped dynamically in
 * the client. The form stays outside Radix content because selection may
 * unmount an embedded form before submit. Locale choice is not a human
 * decision, so it uses the neutral control palette.
 */
export function LocaleSwitcher() {
  const { t, i18n } = useTranslation("common");
  const { pathname, search } = useLocation();
  const formRef = useRef<HTMLFormElement>(null);
  const localeInputRef = useRef<HTMLInputElement>(null);
  const returnToInputRef = useRef<HTMLInputElement>(null);

  // Spell out the four locale self-names as static catalog keys so the i18n
  // extractor can discover them, as required by `docs/i18n.md`.
  const names: Record<SupportedLocale, string> = {
    en: t("locale.name.en"),
    ja: t("locale.name.ja"),
    "zh-Hans": t("locale.name.zhHans"),
    "zh-Hant": t("locale.name.zhHant"),
  };
  const current: SupportedLocale = (SUPPORTED_LOCALES as readonly string[]).includes(i18n.language)
    ? (i18n.language as SupportedLocale)
    : "en";

  const submitLocale = (locale: SupportedLocale) => {
    if (localeInputRef.current === null || returnToInputRef.current === null) return;
    localeInputRef.current.value = locale;
    returnToInputRef.current.value = `${pathname}${search}`;
    formRef.current?.requestSubmit();
  };

  return (
    <>
      <form ref={formRef} method="post" action="/api/locale" className="hidden">
        <input ref={localeInputRef} type="hidden" name="locale" defaultValue="" />
        <input ref={returnToInputRef} type="hidden" name="returnTo" defaultValue="" />
      </form>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-testid="locale-switcher"
            aria-label={t("locale.switcher.label")}
            className={cn(
              "coarse-hit-target inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1.5 text-fg-muted text-meta",
              "hover:bg-ink-tint",
              FOCUS_RING,
            )}
          >
            <span>{names[current]}</span>
            <ChevronDownIcon className="size-3.5" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent aria-label={t("locale.switcher.label")}>
          {SUPPORTED_LOCALES.map((locale) => (
            <DropdownMenuItem
              key={locale}
              data-testid={`locale-option-${locale}`}
              onSelect={() => submitLocale(locale)}
            >
              <CheckIcon className={cn("size-3.5", locale === current ? "text-fg" : "invisible")} />
              {names[locale]}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
