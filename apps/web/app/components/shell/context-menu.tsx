import { accountMenuLinksPoint } from "@matchwire/edition";
import { FragmentPoint } from "../fragment-point";
import { OperatorHelp } from "../operator-help";
import { type KeyboardEvent, type RefObject, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate } from "react-router";
import { SUPPORTED_LOCALES, type SupportedLocale } from "../../i18n/config";
import { CANDIDATE_SWITCH_HREF } from "../../lib/candidate-home";
import { navigationLabels } from "../navigation-labels";
import { orgSettingsDoorOf } from "../org-labels";
import { settingsHref } from "../settings-params";
import { cn, FOCUS_RING } from "../ui/cn";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "../ui/disclosure";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { CheckIcon, ChevronDownIcon } from "../ui/icons";
import type { AppShellIdentity } from "./app-shell";
import { ThemeSegment, useThemeMode } from "./theme-toggle";

/**
 * The header's only user-menu pill: avatar, display name, and chevron. The
 * name is the part of the header row that shortens when the row runs out of
 * room; the trigger's accessible name and the menu's first line keep it whole.
 * Both
 * realm menus lead with the person's own identity (name + email — the staff menu's
 * identity block carries the organization name as its third line, D-262) and the frequent
 * switches inline — the theme segment and the locale disclosure — so a
 * switch completes in one menu open. Both realms then offer Settings,
 * opening their settings modal over the current URL; theme and language
 * intentionally live only here instead of being duplicated in that modal.
 * The staff menu adds the Organization-settings door (`/org/profile`, full staff
 * only — visibility is not access control, ADR-0091).
 * Theme selection persists in the `mw_theme` cookie; locale selection posts
 * to `/api/locale`, sets a cookie, and triggers full SSR.
 * Multi-organization switching is reserved for a later stage; this menu
 * only preserves its placement.
 */
export function ShellContextMenu({
  identity,
  triggerRef,
}: {
  identity: AppShellIdentity;
  /** Lets the settings modal return focus here after Esc/×. */
  triggerRef?: RefObject<HTMLButtonElement | null>;
}) {
  // Keep native forms outside the menu. Radix may unmount selected content
  // before an embedded form submits, so menu items call `requestSubmit()`.
  const signOutFormRef = useRef<HTMLFormElement>(null);
  const localeFormRef = useRef<HTMLFormElement>(null);
  const localeInputRef = useRef<HTMLInputElement>(null);
  const returnToInputRef = useRef<HTMLInputElement>(null);
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const { t } = useTranslation("shell");
  const { t: tCommon, i18n } = useTranslation("common");
  const labels = navigationLabels(t);
  const { mode, setThemeMode } = useThemeMode();
  const orgSettingsDoor = identity.realm === "staff" ? orgSettingsDoorOf(identity) : undefined;
  const [languageOpen, setLanguageOpen] = useState(false);
  const languageToggleRef = useRef<HTMLButtonElement>(null);
  const languageOptionsRef = useRef<HTMLDivElement>(null);
  // Set by the → key alone: once the options are displayed, focus lands on
  // the first one. Space/Enter and a click keep focus on the toggle.
  const [focusFirstLocale, setFocusFirstLocale] = useState(false);
  useEffect(() => {
    if (!languageOpen || !focusFirstLocale) return;
    setFocusFirstLocale(false);
    languageOptionsRef.current
      ?.querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled])')
      ?.focus();
  }, [languageOpen, focusFirstLocale]);

  // The inline language section is a menu item that expands in place, not a
  // Radix Sub, so Radix gives it none of the submenu keys. VoiceOver says
  // "collapsed, menu item" and the ▸ is visible, so the keys a person then
  // tries are the submenu's: → opens and enters, ← closes and returns (D-251).
  // Radix's vertical roving focus ignores the horizontal arrows and the root
  // content has no handler for them, so these handlers own the keys; the
  // theme segment is a radiogroup and keeps its own arrows.
  const onLanguageToggleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowRight") {
      event.preventDefault();
      if (!languageOpen) {
        setFocusFirstLocale(true);
        setLanguageOpen(true);
      }
      return;
    }
    if (event.key === "ArrowLeft" && languageOpen) {
      event.preventDefault();
      setLanguageOpen(false);
    }
  };
  const onLanguageOptionsKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft") return;
    event.preventDefault();
    // Return focus before the options leave the display: a focused element
    // turning display:none drops focus to the body, outside the menu.
    languageToggleRef.current?.focus();
    setLanguageOpen(false);
  };

  // Both realms anchor on the person: a nameless account (candidate sign-up
  // collects no name; a staff name is invite-supplied but nullable)
  // shows their email — a real identity anchor — before the generic
  // account fallback.
  const displayName = identity.name ?? identity.email ?? labels.accountFallback;
  // Both realms show name and email. Candidate email comes from the session;
  // when unavailable, degrade to the name alone.
  const email = identity.email;
  // The fallback avatar is the first letter of the display name; both realms
  // may carry an image avatar (ADR-0157; staff) and fall back
  // here on a load error (e.g. an expired presign in a long-lived tab —
  // revalidation recovers).
  const initial = [...displayName][0] ?? "";
  const avatarUrl = identity.avatarUrl;
  const [failedAvatarUrl, setFailedAvatarUrl] = useState<string | null>(null);
  const showAvatarImage = avatarUrl !== null && avatarUrl !== failedAvatarUrl;

  // Spell out all four self-names so the i18n extractor sees static keys,
  // matching `locale-switcher.tsx`.
  const localeNames: Record<SupportedLocale, string> = {
    en: tCommon("locale.name.en"),
    ja: tCommon("locale.name.ja"),
    "zh-Hans": tCommon("locale.name.zhHans"),
    "zh-Hant": tCommon("locale.name.zhHant"),
  };
  const currentLocale: SupportedLocale = (SUPPORTED_LOCALES as readonly string[]).includes(
    i18n.language,
  )
    ? (i18n.language as SupportedLocale)
    : "en";

  const submitLocale = (locale: SupportedLocale) => {
    if (localeInputRef.current === null || returnToInputRef.current === null) return;
    localeInputRef.current.value = locale;
    returnToInputRef.current.value = `${pathname}${search}`;
    localeFormRef.current?.requestSubmit();
  };

  // Push the modal URL without resetting scroll so Back dismisses it and returns to the
  // same position.
  const openSettings = () => {
    navigate(settingsHref(pathname, new URLSearchParams(search), "account"), {
      preventScrollReset: true,
    });
  };

  return (
    <>
      {/* Native POST keeps sign-out independent of the data router. */}
      <form
        ref={signOutFormRef}
        method="post"
        action={identity.realm === "staff" ? "/org/signout" : "/signout"}
        className="hidden"
      />
      {/*
       * Locale selection also uses a native POST, then redirect and document
       * navigation for a full SSR render. Match `locale-switcher.tsx`; `realm`
       * names the face this menu sits on, so the server persists a candidate's
       * own switch even when a staff session exists too, fails a stale
       * candidate submission closed, and picks that face's home when
       * `returnTo` is unusable.
       */}
      <form ref={localeFormRef} method="post" action="/api/locale" className="hidden">
        <input ref={localeInputRef} type="hidden" name="locale" defaultValue="" />
        <input ref={returnToInputRef} type="hidden" name="returnTo" defaultValue="" />
        <input type="hidden" name="realm" value={identity.realm} />
      </form>
      <DropdownMenu
        onOpenChange={(open) => {
          if (!open) setLanguageOpen(false);
        }}
      >
        <DropdownMenuTrigger asChild>
          <button
            ref={triggerRef}
            type="button"
            data-testid="shell-context-trigger"
            aria-label={displayName}
            className={cn(
              "coarse-hit-target inline-flex min-w-0 max-w-56 cursor-pointer items-center gap-1.5 rounded-full border border-border bg-surface py-1 pr-3 pl-1.5 text-fg-muted text-meta",
              "hover:bg-ink-tint",
              FOCUS_RING,
            )}
          >
            {/* aria-hidden either way: the trigger's aria-label carries the name. */}
            {showAvatarImage ? (
              <img
                src={avatarUrl}
                alt=""
                aria-hidden="true"
                onError={() => setFailedAvatarUrl(avatarUrl)}
                className="size-6 shrink-0 rounded-full border border-border-soft object-cover"
                data-testid="shell-avatar-image"
              />
            ) : (
              <span
                aria-hidden="true"
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-full border border-border-soft bg-surface-2 font-bold text-fg-muted text-sub"
              >
                {initial}
              </span>
            )}
            {/*
             * Below `sm`, hide the name while keeping avatar and chevron. The
             * one-column grid counts the name as zero in the pill's narrowest
             * width, so a header row short of room cuts the name — to nothing
             * if it must — before anything else gives way; a bare truncating
             * span would still count its whole text there.
             */}
            <span className="hidden grid-cols-1 sm:grid">
              <span className="truncate">{displayName}</span>
            </span>
            <ChevronDownIcon className="size-3.5 shrink-0" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuLabel>
            {/*
             * The three lines are where a name the header pill cut is read
             * whole, so none of them cuts: on a menu as wide as the screen a
             * long value folds, anywhere if it has no break of its own.
             */}
            <span
              className="block wrap-anywhere font-semibold text-fg text-meta"
              data-testid="shell-identity-name"
            >
              {displayName}
            </span>
            {/* When the email IS the display name (nameless candidate), one line is enough. */}
            {email === null || email === displayName ? null : (
              <span className="block wrap-anywhere" data-testid="shell-identity-email">
                {email}
              </span>
            )}
            {/*
             * The organization is part of who the person is signed in as, not an
             * explanation (D-085 holds): a bare line in the email's tone, no label,
             * staff only — the pill above stays the person's (D-262).
             */}
            {identity.realm === "staff" ? (
              <span className="block wrap-anywhere" data-testid="shell-identity-org">
                {identity.orgName}
              </span>
            ) : null}
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          {/* The theme section shows three choices; the pick is said by `aria-checked` and the frame, never by a note (D-147). */}
          <DropdownMenuLabel>{labels.theme.sectionLabel}</DropdownMenuLabel>
          <ThemeSegment mode={mode} onSelectMode={setThemeMode} />
          <DropdownMenuSeparator />
          {/*
           * Expand languages inline rather than in a flyout. Prevent Radix's
           * default selection close when toggling the section; the Disclosure
           * trigger owns the actual toggle.
           */}
          <Disclosure open={languageOpen} onOpenChange={setLanguageOpen}>
            <DropdownMenuItem asChild onSelect={(event) => event.preventDefault()}>
              <DisclosureTrigger asChild className="w-full">
                <button
                  ref={languageToggleRef}
                  type="button"
                  data-testid="shell-language-toggle"
                  onKeyDown={onLanguageToggleKeyDown}
                >
                  {labels.language.sectionLabel}
                  <span className="ml-auto flex items-center gap-1 text-fg-muted">
                    {localeNames[currentLocale]}
                    <span aria-hidden="true">{languageOpen ? "▴" : "▸"}</span>
                  </span>
                </button>
              </DisclosureTrigger>
            </DropdownMenuItem>
            {/*
             * Collapsed options stay in SSR markup — the Disclosure content
             * hides them with display:none while closed (its state-scoped
             * class), removing them from focus and accessibility trees.
             */}
            <DisclosureContent
              ref={languageOptionsRef}
              data-testid="shell-language-options"
              onKeyDown={onLanguageOptionsKeyDown}
            >
              {SUPPORTED_LOCALES.map((locale) => (
                <DropdownMenuItem
                  key={locale}
                  data-testid={`shell-locale-option-${locale}`}
                  className="pl-6"
                  onSelect={() => submitLocale(locale)}
                >
                  <CheckIcon
                    className={cn("size-3.5", locale === currentLocale ? "text-fg" : "invisible")}
                  />
                  {localeNames[locale]}
                </DropdownMenuItem>
              ))}
            </DisclosureContent>
          </Disclosure>
          <DropdownMenuSeparator />
          {identity.realm === "staff" ? (
            <>
              {/*
               * Settings opens the staff modal — every role, evaluators
               * included: it inherits the retired security row's reach (2FA
               * registration must stay one menu away for everyone).
               */}
              <DropdownMenuItem data-testid="shell-settings" onSelect={openSettings}>
                {labels.settings}
              </DropdownMenuItem>
              {/*
               * Organization settings is a full page, not a modal. Evaluators do not see it. The door opens the first tab the
               * viewer's rail can open: the core's tabs are the admin's
               * (`/org/profile`), so a non-admin's door is the first item an
               * EE module added at the rail's seat, and with none there is no
               * door. Visibility is not access control — the server
               * gates remain authoritative (ADR-0091).
               */}
              {identity.isEvaluator || orgSettingsDoor === undefined ? null : (
                <DropdownMenuItem asChild data-testid="shell-org-settings">
                  <Link to={orgSettingsDoor} className="no-underline">
                    {labels.orgSettings}
                  </Link>
                </DropdownMenuItem>
              )}
              <DropdownMenuItem asChild data-testid="shell-switch-realm">
                {/*
                 * The door names its realm: the bare `/` forwards a staff-only
                 * visitor back to `/org`, so the home loader reads the explicit
                 * realm — the candidate home, or `/signin` without a session.
                 */}
                <Link to={CANDIDATE_SWITCH_HREF} className="no-underline">
                  {labels.switchToCandidate}
                </Link>
              </DropdownMenuItem>
            </>
          ) : (
            <>
              {/*
               * The modal holds account settings; theme and language remain
               * menu-only so the frequent switches have one obvious home.
               */}
              <DropdownMenuItem data-testid="shell-settings" onSelect={openSettings}>
                {labels.settings}
              </DropdownMenuItem>
              <DropdownMenuItem asChild data-testid="shell-switch-realm">
                <Link to="/org/signin" className="no-underline">
                  {labels.switchToStaff}
                </Link>
              </DropdownMenuItem>
            </>
          )}
          <OperatorHelp audience={identity.realm === "staff" ? "employer" : "candidate"} menu />
          <FragmentPoint point={accountMenuLinksPoint} />
          <DropdownMenuSeparator />
          {/* Sign out uses the danger tone because it is destructive (ADR-0097 §4). */}
          <DropdownMenuItem
            data-testid="shell-signout"
            className="text-error-text"
            onSelect={() => signOutFormRef.current?.requestSubmit()}
          >
            {labels.signOut}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
