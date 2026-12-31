import { useTranslation } from "react-i18next";
import { cn, FOCUS_RING } from "../ui/cn";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { ChevronDownIcon } from "../ui/icons";
import { navigationLabels } from "../navigation-labels";
import { MODE_ICONS, ThemeSegment, useThemeMode } from "./theme-toggle";

/**
 * Theme control for shell-free entrance pages and the public chrome. The
 * pill sits beside the locale switcher in the top-right corner of every
 * entrance surface — the same placement and the same Auto/Light/Dark model
 * as the shell's user menu, hosting the shell's own `ThemeSegment`. Its face
 * is the `LocaleSwitcher`'s: the mode's icon, the mode's NAME and a chevron
 * (D-234, §12 — no icon-only button), and its accessible name says the
 * current state, Theme: Light. The first render takes the mode from
 * the root loader (`InitialThemeContext`) so the word never changes on mount.
 */
export function ThemePill() {
  const { t } = useTranslation("shell");
  const labels = navigationLabels(t);
  const { mode, setThemeMode } = useThemeMode();
  const ModeIcon = MODE_ICONS[mode];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="theme-pill"
          aria-label={t("theme.pillLabel", { mode: labels.theme[mode] })}
          className={cn(
            "coarse-hit-target inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1.5 text-fg-muted text-meta",
            "hover:bg-ink-tint",
            FOCUS_RING,
          )}
        >
          <ModeIcon className="size-3.5" />
          {labels.theme[mode]}
          <ChevronDownIcon className="size-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent aria-label={t("theme.sectionLabel")}>
        <ThemeSegment mode={mode} onSelectMode={setThemeMode} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
