import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  clearThemeCookieString,
  parseThemeCookie,
  themeCookieString,
  type ThemeMode,
} from "../../theme";
import { navigationLabels } from "../navigation-labels";
import { DropdownMenuItem } from "../ui/dropdown-menu";
import { HalfCircleIcon, MoonIcon, SunIcon } from "../ui/icons";

/**
 * Three direct theme choices in the user menu: Auto, Light, and Dark. The
 * `mw_theme` cookie is the only persistence; absence means Auto and follows
 * the OS. Applying `<html data-theme>` makes `light-dark()` resolve through
 * `app.css`; the root loader bakes the same cookie into SSR markup.
 */

function applyThemeMode(next: ThemeMode): void {
  // Secure only over https — browsers silently drop a Secure write on http dev.
  const secure = location.protocol === "https:";
  if (next === "auto") {
    delete document.documentElement.dataset.theme;
    // biome-ignore lint/suspicious/noDocumentCookie: CookieStore is async and not in every browser we serve; the write must land with the data-theme change above so the two never disagree.
    document.cookie = clearThemeCookieString(secure);
    return;
  }
  document.documentElement.dataset.theme = next;
  // biome-ignore lint/suspicious/noDocumentCookie: same — synchronous with the data-theme write above.
  document.cookie = themeCookieString(next, secure);
}

/**
 * The pinned theme the root loader read from the request cookie, provided by
 * `root.tsx` around the whole document. `null` is both "no pin" (Auto) and
 * "no loader data" (an ErrorBoundary render): either way the first render
 * says Auto, which is what the cookie-less document shows anyway.
 */
export const InitialThemeContext = createContext<ThemeMode | null>(null);

/**
 * The shell has one theme state. The first render starts from the root
 * loader's cookie read (`InitialThemeContext`) so the SSR markup and the
 * hydrated tree say the same mode — the entrance pill shows the mode's NAME
 * (D-234), and a word that changed after mount would move the frame. Mount
 * still synchronizes from the cookie for a render without loader data; SSR
 * markup already carries the `data-theme` pin, so mount only reads state and
 * explicit selection applies the DOM change. Keeping side effects out of
 * state updaters makes StrictMode double invocation safe.
 */
export function useThemeMode(): { mode: ThemeMode; setThemeMode: (next: ThemeMode) => void } {
  const initial = useContext(InitialThemeContext);
  const [mode, setMode] = useState<ThemeMode>(initial ?? "auto");
  useEffect(() => {
    const pinned = parseThemeCookie(document.cookie);
    if (pinned !== null) setMode(pinned);
  }, []);
  const setThemeMode = (next: ThemeMode) => {
    applyThemeMode(next);
    setMode(next);
  };
  return { mode, setThemeMode };
}

/** Decorative icon. The meaning is given by the label; each icon hides itself from assistive technology. */
export const MODE_ICONS: Record<ThemeMode, (props: { className?: string }) => ReactNode> = {
  auto: HalfCircleIcon,
  light: SunIcon,
  dark: MoonIcon,
};

const MODES: readonly ThemeMode[] = ["auto", "light", "dark"];

/**
 * Theme choices form a three-option radiogroup. Selection applies immediately
 * and `preventDefault` keeps the menu open. Each radio is a DropdownMenuItem
 * child so Radix's roving focus and arrow keys can reach it; a plain button
 * would not be registered. The child `role="radio"` and `aria-checked` expose
 * the accessibility contract.
 */
export function ThemeSegment({
  mode,
  onSelectMode,
}: {
  mode: ThemeMode;
  onSelectMode: (next: ThemeMode) => void;
}) {
  const { t } = useTranslation("shell");
  const labels = navigationLabels(t);
  // The pick is said by `aria-checked` and the frame alone; no note below the
  // three choices restates it (D-147).
  return (
    <div role="radiogroup" aria-label={labels.theme.sectionLabel} className="flex gap-1 px-2.5">
      {MODES.map((option) => {
        const ModeIcon = MODE_ICONS[option];
        return (
          <DropdownMenuItem
            key={option}
            asChild
            onSelect={(event) => {
              // Suppress close default of Radix to keep menu open after selection.
              event.preventDefault();
              onSelectMode(option);
            }}
            className="flex-1 flex-col gap-0.5 rounded-input border border-border-soft px-1 py-1.5 text-fg-muted text-sub aria-checked:border-wire aria-checked:font-semibold aria-checked:text-fg aria-checked:ring-1 aria-checked:ring-wire aria-checked:ring-inset"
          >
            {/*
             * biome-ignore lint/a11y/useSemanticElements: a native radio input
             * cannot participate in Radix menu-item selection and roving focus.
             * Expose selection with `role="radio"` and `aria-checked` instead.
             */}
            <button
              type="button"
              role="radio"
              aria-checked={mode === option}
              data-testid={`shell-theme-option-${option}`}
            >
              <ModeIcon className="size-3.5" />
              {labels.theme[option]}
            </button>
          </DropdownMenuItem>
        );
      })}
    </div>
  );
}
