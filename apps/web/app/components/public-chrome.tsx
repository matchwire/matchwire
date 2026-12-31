import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { PolicyLinks } from "./policy-links";
import type { usePublicEntry } from "./public-entry";
import { BrandLockup } from "./shell/brand-lockup";
import { LocaleSwitcher } from "./shell/locale-switcher";
import { ThemePill } from "./shell/theme-pill";
import { cn, FOCUS_RING } from "./ui/cn";

/**
 * The chrome of the anonymous public pages (the approved mock's header):
 * the brand lockup home, the locale and theme furniture, and one quiet
 * sign-in text link (the mock's plain anchor). The band is `surface` with a soft bottom border bleeding
 * edge to edge while its row sits on the same `max-w-shell` + 24px the page's
 * `<main>` uses (§2 — the shell's vessel is the page's vessel).
 *
 * It never reads a session: the same HTML goes to a signed-in candidate and
 * to a crawler, so the header cannot show a "my page" door (the mock's
 * signed-in variant is deliberately not drawn — cookie-free identity wins).
 * The hydration beacon is the app-shell posture so shots and tests
 * settle on it.
 */
export function PublicChrome({
  entry,
  signInHref,
  policyLinks = true,
  children,
}: {
  entry?: ReturnType<typeof usePublicEntry>;
  signInHref: string;
  /**
   * The operator's policies in a footer after the page. A page that pins a
   * bar to the bottom of the screen passes `false` and draws them inside its
   * own `<main>`, which already keeps clear of the bar.
   */
  policyLinks?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation("jobs");
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return (
    <>
      {entry?.fragment}
      <header
        data-testid="public-chrome"
        data-hydrated={hydrated ? "true" : undefined}
        className="border-border-soft border-b bg-surface"
      >
        <div className="mx-auto flex w-full max-w-shell flex-wrap items-center justify-between gap-x-4 gap-y-2 px-6 py-4">
          <Link
            {...entry?.header("home")}
            to="/"
            reloadDocument
            rel="noreferrer"
            className={cn(
              "coarse-hit-target inline-flex items-center rounded-input text-fg",
              FOCUS_RING,
            )}
            data-testid="public-chrome-home"
          >
            <BrandLockup className="h-6" />
          </Link>
          {/* The furniture never shrinks into wrapped pills: below the lockup's width it drops to a second row, and where that row is still too narrow the group wraps between its pills. */}
          <div
            className="flex max-w-full shrink-0 flex-wrap items-center justify-end gap-2"
            data-testid="public-chrome-furniture"
          >
            <LocaleSwitcher />
            <ThemePill />
            <Link
              {...entry?.header("login")}
              to={signInHref}
              reloadDocument
              rel="noreferrer"
              className={cn(
                "coarse-hit-target inline-flex items-center px-2 text-meta text-wire-text underline underline-offset-4",
                FOCUS_RING,
              )}
              data-testid="public-chrome-signin"
            >
              {t("public.chrome.signIn")}
            </Link>
          </div>
        </div>
      </header>
      {children}
      {policyLinks ? (
        <PolicyLinks as="footer" className="mx-auto w-full max-w-shell px-6 pb-6" />
      ) : null}
    </>
  );
}
